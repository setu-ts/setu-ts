import { guardLogger } from '../services/guarded-logger.ts';
import { observeCallback, optionChecks } from '../checks.ts';
import { respondWithError } from '../errors/error-responder.ts';
import { isUnreachablePathError } from '../errors/missing-file.ts';
import type { HandlerResult, IRequestContext } from '../http.ts';
import type { IFileSystem } from '../runtime.ts';
import { CAPABILITIES } from '../tokens.ts';

import { checkRealPathContained } from './path-containment.ts';
import { sendFile } from './serve-file.ts';
import type { SendStaticFileOptions } from './serve-file.ts';

const checks = optionChecks('common');
const CONTROL = /\p{Cc}/u;
const RESPONDED: HandlerResult = { __handlerResult: true };

/** Marks a rejection of the injected filesystem, so no other error is read as one. */
class FileSystemFailure extends Error {
  /** Set for a path that cannot be reached, so `isUnreachablePathError` sees it too. */
  readonly code: 'ENOENT' | undefined;

  constructor(cause: unknown) {
    super('Static file operation failed.', { cause });
    this.code = isUnreachablePathError(cause) ? 'ENOENT' : undefined;
  }
}

function guardedFileSystem(fs: IFileSystem): IFileSystem {
  const read = async <T>(operation: () => Promise<T>): Promise<T> => {
    try {
      return await operation();
    } catch (error) {
      throw new FileSystemFailure(error);
    }
  };
  // A plain forwarding object works with frozen filesystems and keeps the
  // receiver for injected filesystem methods.
  const { realPath, readStream } = fs;
  const guarded: IFileSystem = {
    readFile: (path) => read(() => fs.readFile(path)),
    stat: (path) => read(() => fs.stat(path)),
    ...(realPath === undefined
      ? {}
      : { realPath: (path: string) => read(() => realPath.call(fs, path)) }),
    ...(readStream === undefined
      ? {}
      : {
          readStream: (path, options) =>
            read(async () => {
              // Node and Bun can expose a stream before the file opens.
              // Read its first chunk before a route sends headers.
              const stream = await readStream.call(fs, path, options);
              const reader = stream.getReader();
              let first: ReadableStreamReadResult<Uint8Array> | undefined;
              try {
                first = await reader.read();
              } catch (error) {
                reader.releaseLock();
                throw error;
              }
              return new ReadableStream<Uint8Array>(
                {
                  async pull(controller) {
                    let chunk: ReadableStreamReadResult<Uint8Array>;
                    try {
                      chunk = first ?? (await reader.read());
                    } catch (error) {
                      reader.releaseLock();
                      throw error;
                    }
                    first = undefined;
                    if (chunk.done) {
                      reader.releaseLock();
                      controller.close();
                    } else {
                      controller.enqueue(chunk.value);
                    }
                  },
                  async cancel(reason: unknown) {
                    try {
                      await read(() => reader.cancel(reason));
                    } finally {
                      reader.releaseLock();
                    }
                  },
                },
                { highWaterMark: 0 },
              );
            }),
        }),
    // Forward lazily so a read-only filesystem double only needs the methods in use.
    writeFile: (path, content) => fs.writeFile(path, content),
    readdir: (path) => fs.readdir(path),
    mkdir: (path, options) => fs.mkdir(path, options),
    rm: (path, options) => fs.rm(path, options),
  };
  return guarded;
}

/** What a static-file route writes its two lines to. */
interface RouteLogger {
  warn(message: string): void;
  info(message: string): void;
}

/** The logger the route was given, or the one the application registered. */
function loggerOf(ctx: IRequestContext, given: RouteLogger | undefined): RouteLogger | undefined {
  if (given !== undefined) return given;
  return ctx.services.has(CAPABILITIES.LOGGER)
    ? guardLogger(ctx.services.get(CAPABILITIES.LOGGER))
    : undefined;
}

/** The system's code for the failure, such as `EACCES`; never its message, which holds the path. */
function codeOf(error: FileSystemFailure): string {
  const code = (error.cause as { readonly code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(code) ? ` (${code})` : '';
}

/** Paired static-file route configuration.
 * @since 0.15.0
 */
export interface StaticFileRouteOptions<R extends HandlerResult | undefined> {
  /** Filesystem for the route. @since 0.15.0 */
  readonly fs: IFileSystem;
  /** Reports filesystem availability changes; the application's logger when absent. @since 0.15.0 */
  readonly logger?: RouteLogger | undefined;
  /** Creates the route using the configured filesystem. @since 0.15.0 */
  readonly create: (
    fs: IFileSystem,
    respond: (
      ctx: IRequestContext,
      file: Omit<SendStaticFileOptions, 'fs'>,
    ) => Promise<HandlerResult>,
    contains: (root: string, target: string) => Promise<boolean>,
  ) => (ctx: IRequestContext, decodedPath: string) => Promise<R>;
  /** Responds to a path that is missing or cannot be reached. @since 0.15.0 */
  readonly missing: (ctx: IRequestContext) => R;
  /** Responds to paths containing control characters. @since 0.15.0 */
  readonly notFound: (ctx: IRequestContext) => HandlerResult;
  /** Responds to malformed URL encoding. @since 0.15.0 */
  readonly malformed: (ctx: IRequestContext) => HandlerResult;
}

/** Creates a static-file route with shared path and filesystem failure handling.
 * @param options - Filesystem, response handlers and route builder
 * @returns A route handler for decoded paths
 * @since 0.15.0
 */
export function createStaticFileRoute<R extends HandlerResult | undefined>(
  options: StaticFileRouteOptions<R>,
): (ctx: IRequestContext) => Promise<R | HandlerResult> {
  options = checks.required.object('options', options);
  const { fs, logger } = options;
  const create = checks.required.func('create', options.create);
  const missing = checks.required.func('missing', options.missing);
  const malformed = checks.required.func('malformed', options.malformed);
  const notFound = checks.required.func('notFound', options.notFound);
  const guarded = guardedFileSystem(fs);
  const serve = create.call(
    options,
    guarded,
    (ctx, file) => sendFile(ctx, { ...file, fs: guarded }, true),
    (root, path) => checkRealPathContained(guarded, root, path, true),
  );
  let failed = false;
  return async (ctx) => {
    let path: string;
    try {
      path = decodeURIComponent(ctx.request.path);
    } catch {
      return malformed.call(options, ctx);
    }
    if (CONTROL.test(path)) return notFound.call(options, ctx);
    try {
      const result = await serve(ctx, path);
      if (failed && result !== undefined && ctx.response.snapshot().status < 400) {
        failed = false;
        observeCallback(
          () => loggerOf(ctx, logger)?.info('Static file serving recovered.'),
          () => {},
        );
      }
      return result;
    } catch (error) {
      if (!(error instanceof FileSystemFailure)) throw error;
      if (isUnreachablePathError(error)) return missing.call(options, ctx);
      if (!failed) {
        failed = true;
        observeCallback(
          () => loggerOf(ctx, logger)?.warn(`Static file serving failed${codeOf(error)}.`),
          () => {},
        );
      }
      respondWithError(ctx, { status: 500, title: 'Internal Server Error' });
      return RESPONDED;
    }
  };
}
