/**
 * Upload middleware — reads `multipart/form-data` through the request's
 * `formData()` accessor (M94b) and exposes files via `ctx.state` plus the
 * typed `getUploadedFile()` / `getUploadedFiles()` helpers.
 *
 * @module
 */
import type {
  FormBody,
  FormFile,
  ILogger,
  IRequestContext,
  MiddlewareFunction,
} from '@setu-ts/common';
import {
  CAPABILITIES,
  formEncodingOf,
  httpStatusHintOf,
  optionChecks,
  parseFormBody,
  respondWithError,
  withUploadMetadata,
  guardLogger,
} from '@setu-ts/common';
import type { UploadedFile, UploadMiddlewareOptions } from '../interfaces/index.ts';

/** Key used to store parsed uploads in `ctx.state`. */
const UPLOADS_STATE_KEY = 'storage-plugin:uploads';

/** Default max file size (10 MB). */
const DEFAULT_MAX_SIZE = 10 * 1024 * 1024;

/** Default field name. */
const DEFAULT_FIELDNAME = 'file';

/** What a browser writes for a double quote inside a file name. */
const ENCODED_QUOTE = '%22';

/**
 * Default ceiling on the body this middleware will parse (50 MB).
 *
 * A CEILING, not a floor. The expression it replaces was
 * `Math.max(maxSize * 2, 50 * 1024 * 1024)` under a comment reading "cap at
 * 50 MB", which made 50 MB the minimum: any `maxSize` above 25 MB raised the
 * bound without limit, so a 100 MB per-file limit delivered a 60 MB body to the
 * handler unchecked (X8-3).
 */
const DEFAULT_MAX_BODY_BYTES = 50 * 1024 * 1024;

const checks = optionChecks('storage-plugin', { error: (message) => new RangeError(message) });

/**
 * Slack added to `maxSize` for multipart framing — the boundary delimiters,
 * per-part headers and CRLFs that wrap the file bytes. Generous on purpose: it
 * must never reject a payload whose FILE is within `maxSize`, because that
 * would refuse a legitimate upload.
 */
const MULTIPART_FRAMING_ALLOWANCE = 8 * 1024;

/**
 * Resolves the byte ceiling on the body this middleware will parse.
 *
 * `Math.min` against the ceiling is the whole fix: the bound follows `maxSize`
 * upward only until it reaches the ceiling the option documents.
 *
 * Both inputs are validated, because `NaN` propagates through `Math.min` and
 * every later `>` comparison against it is `false` — so a single
 * `maxSize: Number(process.env.MAX)` with an unset variable would silently
 * disable BOTH the body bound and the per-file limit, leaving the middleware
 * parsing an unbounded multipart body. Failing here surfaces it at route setup
 * with the option named, which is this repo's rule for a bad configuration.
 *
 * @param maxSize - Per-file limit in bytes
 * @param maxBodyBytes - Configured ceiling, or `undefined` for the default
 * @returns The effective bound in bytes
 * @throws {RangeError} If either value is not a finite, non-negative number
 */
export function resolveMaxBodyBytes(maxSize: number, maxBodyBytes?: number): number {
  const size = checks.required.number('maxSize', maxSize, { min: 0 });
  const ceiling = checks.number('maxBodyBytes', maxBodyBytes, { min: 0 }) ?? DEFAULT_MAX_BODY_BYTES;
  return Math.min(size * 2 + MULTIPART_FRAMING_ALLOWANCE, ceiling);
}

/**
 * Creates an upload middleware factory.
 *
 * Checks the declared `Content-Length`, reads the body once through
 * `ctx.request.bytes()` and caps that length against
 * {@linkcode resolveMaxBodyBytes} BEFORE the form is touched, then obtains the
 * form through the request's `formData()` accessor — or, when the request
 * omits that optional member (an out-of-repo `IRequest`), through the same
 * shared `parseFormBody` the accessor itself calls — and enforces
 * `maxSize`/`allowedMimeTypes`/`maxFiles` on the field's FILE parts before
 * storing the result under `'storage-plugin:uploads'` in `ctx.state`. Every
 * refusal short-circuits without calling `next`. Parsing is the shared one
 * parse (M94b): a `csrfFormMiddleware` that already read the same form ahead
 * of this middleware costs it nothing, because the accessor memoizes. The
 * policy (every bound and every refusal status) stayed here; only the parse
 * moved to `common`.
 *
 * A part carrying no `filename` under the field name is a plain form value in
 * the web standard's terms and is not reported as an upload, and neither is a
 * part whose `filename` is empty — which is what a browser sends for a file
 * field left empty. A double quote in a file name, which a browser writes as
 * `%22`, is put back in {@linkcode UploadedFile.filename}; nothing else in it
 * is decoded.
 *
 * Refusals are answered `413` when something was too large — the request body
 * against {@linkcode resolveMaxBodyBytes}, or one file against `maxSize` — and
 * `400` when the request was genuinely malformed or otherwise unacceptable
 * (too many files, an unparseable body). A disallowed MIME type answers
 * `415 Unsupported Media Type`. Both size
 * refusals previously answered `400`, which told a client it had sent
 * something malformed when it had only sent something big.
 *
 * @param options - Middleware configuration
 * @returns A middleware function
 */
export function createUploadMiddleware(options?: UploadMiddlewareOptions): MiddlewareFunction {
  const config = checks.object('options', options);
  const fieldname = checks.text('fieldname', config?.fieldname) ?? DEFAULT_FIELDNAME;
  const countRange = { min: 1, max: Number.MAX_SAFE_INTEGER, integer: true };
  const maxSize = checks.number('maxSize', config?.maxSize, countRange) ?? DEFAULT_MAX_SIZE;
  const allowedMimeTypes = checks.textList('allowedMimeTypes', config?.allowedMimeTypes);
  const maxFiles = checks.number('maxFiles', config?.maxFiles, countRange);
  const maxBodyBytes = resolveMaxBodyBytes(maxSize, config?.maxBodyBytes);

  const middleware: MiddlewareFunction = async (ctx, next) => {
    const ct = ctx.request.headers.get('content-type') ?? '';

    // Only process multipart requests — the ONE classifier (M94b), which also
    // case-folds where the private `includes()` it replaces did not. A
    // multipart type with no `boundary=` classifies as not-a-form and passes
    // through, like any other request this middleware would not parse.
    if (formEncodingOf(ct) !== 'multipart') {
      await next();
      return;
    }

    // Check Content-Length header early to reject oversized bodies before buffering.
    const clHeader = ctx.request.headers.get('content-length');
    if (clHeader !== null) {
      const contentLength = parseInt(clHeader, 10);
      if (!isNaN(contentLength) && contentLength > maxBodyBytes) {
        respondWithError(ctx, {
          status: 413,
          title: 'Request entity too large',
          detail: `Request body exceeds the maximum allowed size of ${maxBodyBytes} bytes`,
        });
        return;
      }
    }

    try {
      const body = await ctx.request.bytes();
      if (body.length === 0) {
        await next();
        return;
      }

      // Hard cap on buffered bytes — reject without parsing.
      if (body.length > maxBodyBytes) {
        respondWithError(ctx, {
          status: 413,
          title: 'Request entity too large',
          detail: `Request body exceeds the maximum allowed size of ${maxBodyBytes} bytes`,
        });
        return;
      }

      // ONE form parse (M94b): through the request's memoized accessor when
      // the request carries it, through the same shared `parseFormBody` when
      // it does not — the branch an out-of-repo `IRequest` takes. The guard
      // above guarantees this parse cannot reject with a `415`.
      const form: FormBody =
        ctx.request.formData !== undefined ? await ctx.request.formData() : parseFormBody(body, ct);

      // The field's FILE parts only. `typeof value !== 'string'` is exactly
      // the web standard's discriminator — a part is a file when it declared
      // a `filename`. An EMPTY filename is what a browser sends for a file
      // field left empty, whatever bytes travel with it, so such a part is
      // left out here — before `maxFiles`, `maxSize` and `allowedMimeTypes`
      // are checked, and before it could count against any of them. A part
      // with NO filename under the field name is a plain form value and is
      // not an upload either (CHANGELOG).
      const files = form
        .getAll(fieldname)
        .filter((value): value is FormFile => typeof value !== 'string' && value.filename !== '');

      // Enforce maxFiles cap.
      if (maxFiles !== undefined && files.length > maxFiles) {
        respondWithError(ctx, {
          status: 400,
          title: 'Too many files',
          detail: `Maximum ${maxFiles} file(s) allowed`,
        });
        return;
      }

      // Validate each file.
      const uploaded: UploadedFile[] = [];
      for (const file of files) {
        if (file.data.length > maxSize) {
          respondWithError(ctx, {
            status: 413,
            title: 'File too large',
            detail: `Maximum size is ${maxSize} bytes`,
          });
          return;
        }
        if (allowedMimeTypes && !allowedMimeTypes.includes(file.mimeType)) {
          respondWithError(ctx, {
            status: 415,
            title: 'Unsupported Media Type',
            detail: `Type '${file.mimeType}' not allowed`,
          });
          return;
        }
        uploaded.push({
          name: fieldname,
          // A browser cannot put a raw double quote inside the quoted
          // `filename="…"` parameter, so it percent-encodes it as `%22`;
          // that one sequence is put back. Nothing else is decoded: `%0D`,
          // `%0A` or `%41` stay exactly as the client sent them.
          filename: file.filename.replaceAll(ENCODED_QUOTE, '"'),
          data: file.data,
          mimeType: file.mimeType,
          size: file.data.length,
        });
      }

      // Store under state key.
      ctx.state.set(UPLOADS_STATE_KEY, uploaded);
    } catch (error) {
      // A REFUSED body is answered as the refusal, never as a malformed one
      // (V5-1). Since M90a the read above can reject rather than return:
      // `RuntimePlugin({ maxBodyBytes })` bounds it and rejects with a
      // 413-hinted `RequestBodyTooLargeError`. Reporting that as
      // `400 Failed to parse multipart body` named the wrong cause — the body
      // was never parsed — and the wrong remedy, since a client told its
      // multipart is malformed will re-send the same oversized upload. The
      // hint IS an `ErrorResponseInit`, so it is served through the same
      // responder and comes out in the application's configured format.
      const hint = httpStatusHintOf(error);
      if (hint !== undefined) {
        respondWithError(ctx, hint);
        return;
      }
      // A malformed multipart body → 400. The catch guards ONLY the parse and
      // validation above; `await next()` runs after it, so a downstream handler
      // failure is no longer reported as a malformed body (X8-1). A genuinely
      // malformed body is still diagnosable through the warn log.
      logMalformedBody(ctx, error);
      respondWithError(ctx, {
        status: 400,
        title: 'Bad Request',
        detail: 'Failed to parse multipart body',
      });
      return;
    }

    await next();
  };
  // The brand describes what this middleware accepts, so a documentation
  // generator can show the route's multipart body; it changes no behaviour.
  // Options the brand cannot describe are refused here, so a generator never
  // silently loses the body.
  return withUploadMetadata(middleware, {
    fieldname,
    maxBytes: maxSize,
    ...(maxFiles === undefined ? {} : { maxFiles }),
    ...(allowedMimeTypes === undefined ? {} : { mimeTypes: allowedMimeTypes }),
  });
}

/**
 * Logs a caught multipart parse/validation failure at `warn` level when a
 * logger is registered. Guarded so a missing or broken logger can never turn a
 * rejected upload into a crashed request.
 *
 * @param ctx - The request context (supplies the logger registry)
 * @param error - The caught error
 */
function logMalformedBody(ctx: IRequestContext, error: unknown): void {
  try {
    if (!ctx.services.has(CAPABILITIES.LOGGER)) {
      return;
    }
    const logger = guardLogger(ctx.services.get<ILogger>(CAPABILITIES.LOGGER));
    const err = error instanceof Error ? error : new Error(String(error));
    logger.warn('Failed to parse multipart body', {
      error: err.message,
      stack: err.stack,
    });
  } catch {
    // No safe channel remains — degrade silently.
  }
}

/**
 * Reads the parsed uploads this middleware stored in `ctx.state` for one
 * field name. The one lookup both helpers share.
 *
 * @param ctx - The request context
 * @param fieldname - The field name, or `undefined` for the default
 * @returns The uploads of that field, in order
 */
function uploadsOf(
  ctx: { state: Map<string, unknown> },
  fieldname: string | undefined,
): readonly UploadedFile[] {
  const uploads = ctx.state.get(UPLOADS_STATE_KEY) as UploadedFile[] | undefined;
  if (uploads === undefined || uploads.length === 0) return [];
  const name = fieldname ?? DEFAULT_FIELDNAME;
  return uploads.filter((file) => file.name === name);
}

/**
 * Retrieves the first uploaded file for a field name from `ctx.state`.
 *
 * @param ctx - The request context
 * @param fieldname - The form field name (default `'file'`)
 * @returns The uploaded file, or `undefined` if none found
 * @since 0.1.0
 */
export function getUploadedFile(
  ctx: { state: Map<string, unknown> },
  fieldname?: string,
): UploadedFile | undefined {
  return uploadsOf(ctx, fieldname)[0];
}

/**
 * Retrieves every uploaded file for a field name from `ctx.state`, in the
 * order the client sent them.
 *
 * A part with an empty `filename` — a file field the uploader left empty —
 * is not an upload and never appears here, whatever bytes travelled with it;
 * see {@linkcode createUploadMiddleware}.
 *
 * @param ctx - The request context
 * @param fieldname - The form field name (default `'file'`)
 * @returns The uploaded files of that field, in order; `[]` when there is
 *   none
 * @example
 * ```typescript
 * import { createUploadMiddleware, getUploadedFiles } from '@setu-ts/storage-plugin';
 *
 * // A multi-file input under the default 'file' field:
 * app.router.post('/upload', {
 *   middleware: [createUploadMiddleware()],
 *   handler: async (ctx) => {
 *     const files = getUploadedFiles(ctx);
 *     for (const file of files) {
 *       // Your own key: `file.filename` is whatever the client sent.
 *       await storage.put(`uploads/${runtime.uuid()}`, file.data);
 *     }
 *     return ctx.response.json({ stored: files.length });
 *   },
 * });
 * ```
 * @since 0.15.0
 */
export function getUploadedFiles(
  ctx: { state: Map<string, unknown> },
  fieldname: string = DEFAULT_FIELDNAME,
): readonly UploadedFile[] {
  return uploadsOf(ctx, fieldname);
}
