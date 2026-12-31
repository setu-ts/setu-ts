/**
 * The two refusals of a request-body read, shared by every reader of
 * `IRequest`: the buffered ones and `bodyStream()`.
 *
 * @module
 * @since 0.15.0
 */
import { withHttpStatusHint } from './status-hint.ts';

/**
 * Raised when a request body exceeds its bound: `RuntimePlugin({ maxBodyBytes })`,
 * the route's `maxBodyBytes`, or the `maxBytes` of the `bodyStream()` call that read it.
 *
 * Branded with a `413` {@linkcode withHttpStatusHint HTTP status hint}, so an
 * application running `errorHandler` answers `413 Content Too Large` in its
 * configured format rather than the masked `500` an unbranded throw from this
 * depth would produce. The brand's `detail` names the configured limit, or a
 * generic native limit when none is configured, and never the observed size: the observed size is only ever a lower bound (the read stops
 * at the cap), so reporting it would be misleading.
 *
 * @since 0.15.0
 */
export class RequestBodyTooLargeError extends Error {
  /** The configured cap in bytes, or Infinity when only a native limit is known. */
  readonly maxBodyBytes: number;

  /**
   * Builds the refusal for a body that exceeded its bound.
   *
   * @param maxBodyBytes - The bound, or omitted for an unknown native limit
   * @param limitName - What set the bound, for the message (since 0.15.0)
   */
  constructor(
    maxBodyBytes: number = Infinity,
    limitName: string = 'RuntimePlugin({ maxBodyBytes })',
  ) {
    const detail =
      maxBodyBytes === Infinity
        ? 'Request body exceeds the runtime maximum size.'
        : `Request body exceeds the maximum of ${maxBodyBytes} bytes.`;
    super(
      maxBodyBytes === Infinity
        ? detail
        : `Request body exceeds the configured maximum of ${maxBodyBytes} bytes (${limitName})`,
    );
    this.name = 'RequestBodyTooLargeError';
    this.maxBodyBytes = maxBodyBytes;
    withHttpStatusHint(this, {
      status: 413,
      // `'Payload Too Large'` rather than RFC 9110's newer
      // `'Content Too Large'`: it is what `@setu-ts/exceptions` maps 413 to,
      // and what `requestSizeMiddleware` already reports for the same
      // condition. A Problem Details formatter derives `title` from the status
      // anyway, so a different string here would only make the two 413 sites
      // disagree in the `'default'` format.
      title: 'Payload Too Large',
      detail,
    });
  }
}

/**
 * A native body read failed, usually because the peer closed the connection.
 * Carries a fixed, safe 400 status hint; native detail is retained only as cause.
 * The shared error serializer logs only the native cause's class and fixed detail.
 * @example
 * ```typescript
 * if (error instanceof RequestBodyReadError) recordClientReadFailure();
 * ```
 * @since 0.15.0
 */
export class RequestBodyReadError extends Error {
  /** @param cause - The native read failure, never included in the served detail */
  constructor(cause: unknown) {
    const detail = 'The request body could not be read; the client closed the connection.';
    super(detail, { cause });
    this.name = 'RequestBodyReadError';
    // The shared error serializer logs only this cause's class (common's
    // redact-cause brand); the native message may carry request data.
    Object.defineProperty(this, Symbol.for('setu.serialize.redact-cause'), { value: true });
    withHttpStatusHint(this, { status: 400, title: 'Bad Request', detail });
  }
}
