/**
 * The HTTP status an uncaught transport error of this client stands for.
 *
 * A deliberate local copy of the part of `toBackendFault` in
 * `@setu-ts/common` that `fetch` can report: the browser-portable SDK carries
 * no other `common` runtime code. A conformance test runs both over one table.
 *
 * @module
 */

/** The global key `errorHandler()` reads (`HTTP_STATUS_HINT` in `@setu-ts/common`). */
const HTTP_STATUS_HINT = Symbol.for('setu.http.status-hint');

/** How many errors of a cause chain are read. */
const MAX_CAUSE_DEPTH = 5;

/** The connection was never made, so nothing was sent. */
const NOT_SENT_CODES: ReadonlySet<unknown> = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/** The connection was lost, or went quiet, after the request may have been sent. */
const ANSWER_LOST_CODES: ReadonlySet<unknown> = new Set([
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

/** Deno reports the stage in the message only. */
const DENO_NOT_SENT = /^error sending request .*: client error \(Connect\)/s;
const DENO_ANSWER_LOST =
  /^error sending request .*: client error \(SendRequest\)|^Connection reset by peer \(os error \d+\)$|^error reading a body from connection/s;

/** The status one error of the chain stands for. */
function statusOf(entry: Record<string, unknown>): 503 | 504 | undefined {
  const { code, syscall, message } = entry;
  if (ANSWER_LOST_CODES.has(code)) return 504;
  if (NOT_SENT_CODES.has(code)) return syscall === 'read' || syscall === 'write' ? 504 : 503;
  if (typeof message !== 'string') return undefined;
  if (DENO_ANSWER_LOST.test(message)) return 504;
  return DENO_NOT_SENT.test(message) ? 503 : undefined;
}

/**
 * Marks a transport error in place with the status `errorHandler()` answers
 * when nothing catches it. An error that already has one keeps it, and a
 * frozen error is returned as it is.
 *
 * @param error - The error to mark
 * @param status - `503` when nothing was sent, `504` when the answer was lost
 * @returns The same error
 */
export function markTransportError<T extends Error>(error: T, status: 503 | 504): T {
  try {
    if ((error as { [HTTP_STATUS_HINT]?: unknown })[HTTP_STATUS_HINT] !== undefined) return error;
    Object.defineProperty(error, HTTP_STATUS_HINT, {
      value:
        status === 503
          ? {
              status,
              title: 'Service Unavailable',
              detail: 'The upstream service could not be reached.',
            }
          : {
              status,
              title: 'Gateway Timeout',
              detail: 'The upstream service did not complete its answer.',
            },
      configurable: true,
    });
  } catch {
    // A frozen error, or one whose properties throw, stays unmarked.
  }
  return error;
}

/**
 * Marks an error `fetch` rejected with, when its cause chain names a
 * connection failure. A call the caller aborted stays unmarked.
 *
 * @param error - The thrown value
 * @param signal - The caller's own signal
 */
export function markFetchFailure(error: unknown, signal?: AbortSignal): void {
  if (signal?.aborted || !(error instanceof Error)) return;
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth++) {
    if (typeof current !== 'object' || current === null) return;
    try {
      const entry = current as Record<string, unknown>;
      const status = statusOf(entry);
      if (status !== undefined) {
        markTransportError(error, status);
        return;
      }
      current = entry.cause;
    } catch {
      return;
    }
  }
}
