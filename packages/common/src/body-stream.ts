/**
 * The bounded request-body stream behind {@linkcode IRequest.bodyStream},
 * written once for every implementer of `IRequest`.
 *
 * Applications call `ctx.request.bodyStream()`; this module is for a package
 * that provides its own request, and is served as `@setu-ts/common/body-stream`.
 *
 * @module
 * @since 0.15.0
 */
import { optionChecks } from './checks.ts';
import { RequestBodyReadError, RequestBodyTooLargeError } from './errors/request-body.ts';

const checks = optionChecks('common');

/**
 * How {@linkcode boundedBodyStream} bounds and closes its source.
 *
 * @since 0.15.0
 */
export interface BodyStreamOptions {
  /** The largest body in bytes, `0` for none at all; no bound when absent. */
  readonly maxBytes?: number;
  /** What set the bound, for the message of `RequestBodyTooLargeError`. */
  readonly limitName?: string;
  /**
   * Whether the source is released, not cancelled, when the read stops early.
   * Needed for {@linkcode isInProcessFormData}, whose source crashes Node when
   * it is cancelled.
   */
  readonly release?: boolean;
  /** Called once the whole body has been read. */
  readonly onEnd?: () => void;
}

/** Names a typed array's type, and gives `undefined` for anything else. */
const typedArrayName = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype),
  Symbol.toStringTag,
)!.get!;

/**
 * Refuses a chunk of a request body that is not a `Uint8Array`. Only an
 * in-process request can hold one. A string has no byte length, so it would
 * pass any bound; another view, such as a `DataView`, would be copied wrongly.
 *
 * @param chunk - The chunk a body stream gave
 * @throws {TypeError} When the chunk is anything else
 * @since 0.15.0
 */
export function assertBodyChunk(chunk: unknown): asserts chunk is Uint8Array {
  // The built-in getter, not `instanceof`: a chunk may come from another realm.
  const type: unknown = typedArrayName.call(chunk);
  if (type !== 'Uint8Array') {
    throw new TypeError(
      `A request body stream must give Uint8Array chunks, got ${String(type ?? typeof chunk)}.`,
    );
  }
}

/**
 * Wraps a request body in a stream that errors once more than `maxBytes` have
 * passed. Nothing is read ahead of the consumer.
 *
 * The stream errors with {@linkcode RequestBodyTooLargeError} past the bound
 * and {@linkcode RequestBodyReadError} when the source fails or gives a chunk that is
 * not a `Uint8Array`, and stops the source when it is refused or cancelled.
 *
 * @param source - The body: a stream, the bytes a buffered read returned, or
 *   `null` for no body
 * @param options - The bound and how the source is closed
 * @returns The bounded stream
 * @throws {RangeError} When `maxBytes` is not a whole number of bytes from 0
 * @throws {TypeError} When the source stream is already locked
 * @since 0.15.0
 */
export function boundedBodyStream(
  source: ReadableStream<Uint8Array> | Promise<Uint8Array> | null,
  options: BodyStreamOptions = {},
): ReadableStream<Uint8Array> {
  const { maxBytes = Infinity, limitName } = options;
  const release = checks.boolean('release', options.release) ?? false;
  const onEnd = checks.func('onEnd', options.onEnd);
  if (options.maxBytes !== undefined && !(Number.isSafeInteger(maxBytes) && maxBytes >= 0)) {
    throw new RangeError(`maxBytes must be a whole number of bytes from 0, got ${maxBytes}.`);
  }
  const reader = readerOf(source);
  let stopped = false;
  const stop = async (reason?: unknown): Promise<void> => {
    stopped = true;
    if (release) reader.releaseLock?.();
    else await reader.cancel(reason);
  };
  let total = 0;
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        let next: BodyRead;
        try {
          next = await reader.read();
          // Cancelled meanwhile: the read ended because of that, not the body.
          if (stopped) return;
          if (!next.done) assertBodyChunk(next.value);
          if (!next.done && (total += next.value.byteLength) > maxBytes) {
            throw new RequestBodyTooLargeError(maxBytes, limitName);
          }
        } catch (error) {
          controller.error(asBodyReadFailure(error));
          // Stopping a source that has already failed rejects; the failure
          // above is the one to report.
          await stop(error).catch(() => {});
          return;
        }
        if (next.done) {
          if (onEnd !== undefined) await onEnd();
          if (!stopped) controller.close();
        } else {
          controller.enqueue(next.value);
        }
      },
      cancel: stop,
    },
    { highWaterMark: 0 },
  );
}

/** One read, in the form that both Node's and Deno's own stream types fit. */
type BodyRead = { readonly done: false; readonly value: Uint8Array } | { readonly done: true };

/** The part of a stream reader the wrapper drives. */
interface BodyReader {
  read(): Promise<BodyRead>;
  cancel(reason?: unknown): Promise<void>;
  releaseLock?(): void;
}

/** One reader over the three shapes a body takes. */
function readerOf(source: ReadableStream<Uint8Array> | Promise<Uint8Array> | null): BodyReader {
  if (source !== null && 'getReader' in source) return source.getReader();
  let bytes = source;
  return {
    async read() {
      const value = await bytes;
      bytes = null;
      return value === null || value.byteLength === 0 ? { done: true } : { done: false, value };
    },
    cancel: () => Promise.resolve(),
  };
}

/**
 * Names a failed body read: a size refusal stays one, Bun's own size limit
 * becomes one, and any other failure is {@linkcode RequestBodyReadError}.
 *
 * @param error - What the read rejected with
 * @param maxBodyBytes - The server's bound, for a refusal by the runtime itself
 * @returns The error to report
 * @since 0.15.0
 */
export function asBodyReadFailure(
  error: unknown,
  maxBodyBytes?: number,
): RequestBodyTooLargeError | RequestBodyReadError {
  if (error instanceof RequestBodyTooLargeError || error instanceof RequestBodyReadError) {
    return error;
  }
  if (error instanceof Error && error.message === 'Request body exceeded maxRequestBodySize') {
    return new RequestBodyTooLargeError(maxBodyBytes);
  }
  return new RequestBodyReadError(error);
}

/**
 * The error of a buffered read, or a second `bodyStream()`, after the body was
 * taken as a stream: a mistake in the application, not in the request.
 *
 * @returns The error
 * @since 0.15.0
 */
export function bodyTakenError(): Error {
  return new Error(
    'The request body was already taken with bodyStream(). Read it once: as a stream, ' +
      'or with bytes(), text(), json() or formData().',
  );
}

/** Only undici's generated, unquoted FormData content type; media types are case-insensitive. */
const UNDICI_FORM_DATA = /^multipart\/form-data; boundary=----formdata-undici-0\d{11}$/i;

/**
 * Whether a content type is the one Node gives a `FormData` body. When such a
 * request never crossed a socket, its source can enqueue after it was
 * cancelled, which ends the process (`ERR_INVALID_STATE`).
 *
 * @param contentType - The request's `content-type` header
 * @returns Whether the body may be Node's in-memory `FormData`
 * @since 0.15.0
 */
export function isInProcessFormData(contentType: string | null): boolean {
  return UNDICI_FORM_DATA.test(contentType ?? '');
}
