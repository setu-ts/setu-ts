/**
 * The answer for a request `@hono/node-server` refuses before it builds a web
 * request, for example an encoded dot segment (`%2e`) or a backslash in the
 * path, or a `Host` header it cannot read. The framework's pipeline never sees
 * such a request, and the library's own answer is an empty `400` that nothing
 * logs.
 *
 * Internal: not exported from the package barrel.
 *
 * @module
 */

/** The fixed problem document. The request is not available, so it reflects nothing. */
const REFUSED_BODY = JSON.stringify({
  type: 'about:blank',
  title: 'Bad Request',
  status: 400,
  detail: 'The request target or host is not valid.',
});

/** No application middleware runs for this answer, so it carries its own headers. */
const REFUSED_HEADERS = {
  'content-type': 'application/problem+json',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
} as const;

/**
 * Why the library refused. Its own refusals are fixed sentences. An unexpected
 * failure is wrapped with the original message copied, and that text can quote
 * a header, so it never reaches the log.
 */
function reasonOf(error: Error): string {
  const { cause } = error;
  return cause instanceof Error && cause.message === error.message
    ? 'Invalid request'
    : error.message;
}

/**
 * Builds the handler that answers and reports a refused request.
 *
 * @param report - Receives one record for each refused request
 * @returns The handler
 */
export function createRefusalHandler(
  report: ((record: Readonly<Record<string, unknown>>) => void) | undefined,
): (error: Error) => Response {
  return (error) => {
    try {
      report?.({
        level: 'warn',
        msg: 'Request refused before routing',
        statusCode: 400,
        reason: reasonOf(error),
      });
    } catch {
      // Reporting must never change the refusal.
    }
    return new Response(REFUSED_BODY, { status: 400, headers: { ...REFUSED_HEADERS } });
  };
}

/**
 * Builds the `errorHandler` for node-server's request listener.
 *
 * Installing one replaces both of the library's fallbacks, so the other is
 * reproduced: a fetch callback that throws or rejects is an empty `504` for a
 * `TimeoutError` and an empty `500` for anything else. A refusal is recognized
 * by the library's own class, because an application error may share its name.
 *
 * @param refusalClass - node-server's `RequestError`
 * @param onRefused - Answers a refused request
 * @returns The handler
 */
export function createServeErrorHandler(
  refusalClass: abstract new (...args: never[]) => Error,
  onRefused: (error: Error) => Response,
): (error: unknown) => Response {
  return (error) => {
    if (error instanceof refusalClass) return onRefused(error);
    const timedOut =
      error instanceof Error &&
      (error.name === 'TimeoutError' || error.constructor.name === 'TimeoutError');
    return new Response(null, { status: timedOut ? 504 : 500 });
  };
}
