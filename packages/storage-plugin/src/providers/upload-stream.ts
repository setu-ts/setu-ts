/** Shared web-stream upload helpers. @module */
import { withDeadline, withHttpStatusHint } from '@setu-ts/common';
import type { StorageDeadline } from './fault.ts';
import { storageDeadlineError, toStorageError } from './fault.ts';

/** The provider's timer surface, or the ambient timers. */
type Timing = NonNullable<StorageDeadline['timing']>;

/**
 * The error a streamed upload fails with when the producer holds a demanded
 * chunk for `requestTimeoutMs`. The producer, not the backend, stalled, so it
 * carries a `408` status hint and is never reported as a backend outage.
 * Internal: not exported from the package barrel.
 *
 * @since 0.14.1
 */
export class UploadSourceStallError extends Error {
  override readonly name = 'UploadSourceStallError';

  /**
   * @param deadline - The provider's bound
   * @param provider - The provider name
   */
  constructor(deadline: StorageDeadline, provider: string) {
    super(
      `storage-plugin (${provider}): put: the upload source sent nothing for ${deadline.timeoutMs} ms`,
    );
    withHttpStatusHint(this, {
      status: 408,
      title: 'Request Timeout',
      detail: 'The upload body stopped arriving before it ended.',
    });
  }
}

/**
 * A no-progress bound over a whole streamed upload. Any progress, a chunk
 * read from the caller or the SDK reporting bytes sent, restarts the bound;
 * `requestTimeoutMs` with no progress at all rejects {@linkcode expired}.
 *
 * @since 0.14.1
 */
export interface UploadWatchdog {
  /**
   * Rejects once the bound passes with no progress: with
   * {@linkcode UploadSourceStallError} when a demanded chunk was still
   * pending from the producer, otherwise with the provider's deadline error.
   * Never settles when the bound is `0` or after {@linkcode stop}.
   */
  readonly expired: Promise<never>;
  /** Records progress and restarts the bound. */
  progress(): void;
  /** Records whether a demanded chunk is pending from the producer. */
  reading(pending: boolean): void;
  /** Disarms the bound. */
  stop(): void;
}

/**
 * Arms a no-progress bound for one upload. The caller races the SDK's
 * completion against {@linkcode UploadWatchdog.expired} and, when it loses,
 * aborts the SDK transfer (S3 `Upload.abort`, a destroyed GCS write stream).
 *
 * @param deadline - The provider's bound
 * @param provider - The provider name, for the expiry message
 * @returns The armed watchdog
 * @since 0.14.1
 */
export function createUploadWatchdog(deadline: StorageDeadline, provider: string): UploadWatchdog {
  const { promise, reject } = Promise.withResolvers<never>();
  // Racers observe the rejection; this keeps an unraced expiry unreported.
  promise.catch(() => {});
  let pending = false;
  const reading = (value: boolean): void => {
    pending = value;
  };
  if (deadline.timeoutMs === 0) {
    return { expired: promise, progress: () => {}, reading, stop: () => {} };
  }
  const setTimer: Timing['setTimer'] =
    deadline.timing?.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer: Timing['clearTimer'] =
    deadline.timing?.clearTimer ??
    ((handle) => {
      clearTimeout(handle as ReturnType<typeof setTimeout>);
    });
  let stopped = false;
  const fire = (): void => {
    stopped = true;
    reject(
      pending
        ? new UploadSourceStallError(deadline, provider)
        : storageDeadlineError(deadline, provider, 'put'),
    );
  };
  let timer = setTimer(fire, deadline.timeoutMs);
  return {
    expired: promise,
    progress: (): void => {
      if (stopped) return;
      clearTimer(timer);
      timer = setTimer(fire, deadline.timeoutMs);
    },
    reading,
    stop: (): void => {
      if (stopped) return;
      stopped = true;
      clearTimer(timer);
    },
  };
}

/**
 * The wrapper a provider hands its SDK in place of the caller's body.
 *
 * @since 0.14.1
 */
export interface UploadBody {
  /** The bounded stream the SDK reads. */
  readonly stream: ReadableStream<Uint8Array>;
  /**
   * Ends the upload: ERRORS the wrapper with `reason` (never closes it, so a
   * backend still reading sees a failure, not the end of the body, and never
   * commits a truncated object) and cancels the caller's body. Inert after
   * the body ended or after a first call.
   */
  stop(reason?: unknown): void;
  /**
   * The producer's own failure, a read rejection or
   * {@linkcode UploadSourceStallError}, once one happened.
   */
  sourceFailure(): { readonly error: unknown } | undefined;
}

/**
 * Bounds each demanded read independently so backpressure and upload duration
 * do not count as a stalled source; a read the producer holds for the bound
 * fails with {@linkcode UploadSourceStallError}. The caller stops the wrapper
 * when its backend stops consuming it. Each chunk read counts as progress for
 * `watchdog`, when one is given, and a pending read is reported to it.
 *
 * @since 0.14.1
 */
export function idleUploadBody(
  body: ReadableStream<Uint8Array>,
  deadline: StorageDeadline,
  provider: string,
  watchdog?: UploadWatchdog,
): UploadBody {
  const reader = body.getReader();
  let released = false;
  let stopped = false;
  let failure: { readonly error: unknown } | undefined;
  let wrapper: ReadableStreamDefaultController<Uint8Array> | undefined;
  const release = (): void => {
    released = true;
    reader.releaseLock();
  };
  const stop = (reason?: unknown): void => {
    if (stopped || released) return;
    stopped = true;
    const error = reason ?? new Error(`storage-plugin (${provider}): put: the upload was stopped`);
    // An errored wrapper fails the backend's pending and later reads; a closed
    // one would read as the end of the body. A no-op once it closed.
    wrapper?.error(error);
    // An application's cancel hook need not settle. The pending read is
    // released synchronously by cancel, independent of that hook.
    void reader.cancel(error).catch(() => {});
    release();
  };
  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller): void {
        wrapper = controller;
      },
      async pull(controller): Promise<void> {
        watchdog?.reading(true);
        try {
          const next = await withDeadline(() => reader.read(), {
            timeoutMs: deadline.timeoutMs,
            onTimeout: () => new UploadSourceStallError(deadline, provider),
            ...(deadline.timing !== undefined && { timing: deadline.timing }),
          });
          // A read the stop released resolves as done: the wrapper is errored.
          if (stopped) return;
          if (next.done) {
            release();
            controller.close();
          } else {
            watchdog?.progress();
            controller.enqueue(next.value);
          }
        } catch (error) {
          if (stopped) return;
          failure = { error };
          stop(error);
        } finally {
          watchdog?.reading(false);
        }
      },
      cancel: (reason: unknown) => stop(reason),
    },
    { highWaterMark: 0 },
  );
  return { stream, stop, sourceFailure: () => failure };
}

/**
 * The error a failed streamed upload reports. A producer failure (the
 * caller's stream erroring, say a client disconnect, or a stall) is rethrown
 * unchanged, so its own status survives; only a backend failure is
 * classified through `toStorageError`.
 *
 * @param error - What the upload rejected with
 * @param source - The upload's wrapper
 * @param provider - The provider name
 * @param singleAttempt - Passed to `toStorageError`
 * @returns The error to throw
 * @since 0.14.1
 */
export function uploadFailure(
  error: unknown,
  source: UploadBody,
  provider: string,
  singleAttempt = false,
): unknown {
  const produced = source.sourceFailure();
  if (produced !== undefined) return produced.error;
  if (error instanceof UploadSourceStallError) return error;
  return toStorageError(error, provider, 'put', singleAttempt);
}

/**
 * Reads a web stream and always releases its reader when a provider fails.
 *
 * This is used by storage backends that explicitly buffer the upload.
 *
 * @param body - Source bytes
 * @returns The collected bytes
 * @since 0.14.1
 */
export async function collectUploadStream(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      chunks.push(next.value);
      length += next.value.byteLength;
    }
  } catch (error) {
    await reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}
