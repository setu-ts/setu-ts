/**
 * The answer for a request that is refused before it reaches the framework's
 * pipeline: a host that is none, on Node, Deno and Bun, and on Node what
 * `@hono/node-server` refuses itself, for example an encoded dot segment
 * (`%2e`) or a backslash in the path. The library's own answer is an empty
 * `400` that nothing logs.
 *
 * Internal: not exported from the package barrel.
 *
 * @module
 */

/** The fixed problem document. It reflects nothing of the request. */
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

/** Receives one record for each refused request. */
type Report = ((record: Readonly<Record<string, unknown>>) => void) | undefined;

/**
 * Reports a refused request and returns the parts of its answer, for a caller
 * that writes to a raw socket.
 *
 * @param report - Receives the record
 * @param reason - Why, quoting nothing of the request
 * @returns The status, headers and body
 * @since 0.15.0
 */
export function refusal(
  report: Report,
  reason: string,
): { readonly status: 400; readonly headers: Headers; readonly body: string } {
  try {
    report?.({ level: 'warn', msg: 'Request refused before routing', statusCode: 400, reason });
  } catch {
    // Reporting must never change the refusal.
  }
  return { status: 400, headers: new Headers(REFUSED_HEADERS), body: REFUSED_BODY };
}

/**
 * Reports a refused request and builds its answer.
 *
 * @param report - Receives the record
 * @param reason - Why, quoting nothing of the request
 * @returns The answer
 * @since 0.15.0
 */
export function refuseRequest(report: Report, reason: string): Response {
  const { body, ...init } = refusal(report, reason);
  return new Response(body, init);
}

/**
 * Builds the handler that answers and reports a request node-server refused.
 *
 * @param report - Receives one record for each refused request
 * @returns The handler
 */
export function createRefusalHandler(report: Report): (error: Error) => Response {
  return (error) => refuseRequest(report, reasonOf(error));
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
