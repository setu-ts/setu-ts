/**
 * The one named error an outbound request to a user-supplied URL is refused
 * with.
 *
 * A framework call whose target a user or tenant chose — a webhook endpoint, a
 * callback, a link preview — must never reach an internal address, follow a
 * redirect, read an unbounded response, send an oversized request body, or
 * carry credentials in its URL. The runtime's guarded fetch
 * (`createGuardedFetch`) enforces those rules and refuses with this class, so
 * caller code branches on `reason` instead of string-matching messages: an
 * `'address'` refusal is permanent (the endpoint is wrong or hostile), a
 * `'protocol'` refusal is a configuration fault, a `'redirect'` refusal means
 * the endpoint moved, `'response-too-large'` and `'request-too-large'` are
 * bounds the endpoint or the caller broke, and `'credentials'` means the URL
 * carried a username or password before the host, which is refused before any socket. The class
 * lives in `common` because application code and other
 * packages catch it, and `common` already holds the named errors.
 *
 * It carries no HTTP status hint: the refusal is about the OUTBOUND call, and
 * how the inbound request answers it (500, retry, disable the endpoint) is the
 * caller's decision.
 *
 * @module
 */

/**
 * Why an outbound request was refused.
 *
 * - `protocol` — the URL's scheme is not `http:` or `https:`.
 * - `address` — the target resolves to, or is the literal of, an address the
 *   guard does not reach (loopback, private, link-local, and the rest of the
 *   non-unicast space).
 * - `redirect` — the response was a 301, 302, 303, 307 or 308; the guard never
 *   follows redirects.
 * - `response-too-large` — the declared `Content-Length`, or the streamed body,
 *   passed `maxResponseBytes`.
 * - `request-too-large` — the request body passed `maxRequestBytes`, known up
 *   front for a string, ArrayBuffer, typed array, Blob, URLSearchParams or FormData body, and counted
 *   while a stream body is buffered.
 * - `credentials` — the URL carried credentials (a username or password before the host), which
 *   Node's own fetch refuses and Bun and Deno would send as Basic auth.
 *
 * @since 0.14.0
 */
export type OutboundRefusalReason =
  'protocol' | 'address' | 'redirect' | 'response-too-large' | 'request-too-large' | 'credentials';

/**
 * Thrown when an outbound request to a user-supplied URL breaks a guard rule.
 *
 * `origin` carries the scheme, host and port only — never the path or query, which
 * routinely carry tokens — so logging the error never leaks a secret. A
 * timeout is NOT this class: it rejects with the same
 * `DOMException('…', 'TimeoutError')` a plain `fetch` produces, so caller code
 * handles both fetches alike.
 *
 * @example
 * ```typescript
 * import { OutboundRequestRefusedError } from '@setu-ts/common';
 *
 * try {
 *   await deliver(endpoint.url, payload);
 * } catch (error) {
 *   if (error instanceof OutboundRequestRefusedError && error.reason === 'address') {
 *     // Permanent: the endpoint points inside the network. Disable it.
 *   }
 * }
 * ```
 *
 * @since 0.14.0
 */
export class OutboundRequestRefusedError extends Error {
  /** Stable error discriminant for consumers that cannot use `instanceof` across realms. */
  override readonly name = 'OutboundRequestRefusedError';

  /** The rule the request broke. */
  readonly reason: OutboundRefusalReason;

  /**
   * The request target's origin — scheme, host and port, without the path or query.
   */
  readonly origin: string;

  /**
   * The refused address, for the `'address'` reason: the IP literal the URL
   * named, or the first resolved address the classifier refused.
   */
  readonly address?: string;

  /**
   * The response status: the redirect's, for the `'redirect'` reason, and the
   * status the server answered with, for a `'response-too-large'` refused on
   * its declared `Content-Length` before the body was read.
   */
  readonly status?: number;

  /**
   * Builds the error. The `message` names the rule that refused the request;
   * for an `'address'` refusal it names the address and, when the caller
   * passes one, the range that address sits in (`addressRangeOf` from the
   * runtime's address policy). Neither the message nor any field carries the
   * path or query.
   *
   * @param reason - The rule the request broke
   * @param origin - The request target's origin (scheme, host and port; no path or query)
   * @param details - The refused `address` for the `'address'` reason (with an
   *   optional range name for the message only), the response `status` for the
   *   `'redirect'` reason and a declared-length `'response-too-large'`; omitted names use the rule's own wording
   */
  constructor(
    reason: OutboundRefusalReason,
    origin: string,
    details?: { address?: string; range?: string; status?: number },
  ) {
    super(messageFor(reason, origin, details));
    this.reason = reason;
    this.origin = origin;
    if (details?.address !== undefined) {
      this.address = details.address;
    }
    if (details?.status !== undefined) {
      this.status = details.status;
    }
  }
}

/** Composes the rule-naming message; the range name is message text, never a field. */
function messageFor(
  reason: OutboundRefusalReason,
  origin: string,
  details?: { address?: string; range?: string; status?: number },
): string {
  const target = `Outbound request to '${origin}'`;
  switch (reason) {
    case 'protocol':
      return `${target} refused: only 'http:' and 'https:' URLs are allowed`;
    case 'address': {
      if (details?.address === undefined) {
        return `${target} refused: the target address is not a public address`;
      }
      const range =
        details.range === undefined
          ? 'is not a public address'
          : `is in the '${details.range}' range, which is not a public address`;
      return `${target} refused: ${details.address} ${range}`;
    }
    case 'redirect':
      return `${target} refused: the response was a ${
        details?.status === undefined ? 'redirect' : `${details.status} redirect`
      }, and redirects are not followed`;
    case 'response-too-large':
      return `${target} refused: the response exceeded the maximum response size`;
    case 'request-too-large':
      return `${target} refused: the request body exceeded the maximum request size`;
    case 'credentials':
      return `${target} refused: URLs that carry credentials (a username or password before the host) are not allowed`;
  }
}
