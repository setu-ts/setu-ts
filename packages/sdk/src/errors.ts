/**
 * SDK error classes.
 *
 * Exported error classes for catching specific failure modes:
 * `HttpClientError` (non-2xx HTTP), `ClientCircuitOpenError` (breaker open),
 * `OpenApiCodegenError` (codegen diagnostics), and — for the realtime client's
 * request/acknowledgement protocol — `RealtimeAckTimeoutError`,
 * `RealtimeDisconnectedError` and `RealtimeAckError`.
 *
 * @module
 */

/**
 * The stable `name` of `@setu-ts/common`'s `OutboundRequestRefusedError`, the
 * one refusal a guarded outbound request (`IRuntimeServices.createGuardedFetch`)
 * rejects with. It is an own readonly field on that class, so every copy of the
 * module spells it the same.
 * @internal
 */
const OUTBOUND_REQUEST_REFUSED_NAME = 'OutboundRequestRefusedError';

/**
 * The rule a guarded outbound request was refused under, when `error` is the
 * `OutboundRequestRefusedError` a guarded fetch rejects with; `undefined` for
 * every other value. The rule is `''` when a value carrying that name holds no
 * readable `reason`.
 *
 * Recognised by `name`, never `instanceof`: the SDK keeps every `common`
 * import type-only, so its browser bundle carries none of that package's
 * runtime code, and a name also matches a second copy of the module in one
 * process. A refusal is PERMANENT — the guard would refuse the same request
 * again — whatever its `reason`, so the retry loop never repeats one. The
 * breaker counts one as a failure only when the origin answered a 5xx.
 *
 * @param error - A rejection from the fetch seam
 * @returns The refusal's rule, `''` for an unreadable one, or `undefined`
 * @internal
 */
export function outboundRefusalReasonOf(error: unknown): string | undefined {
  let refused = false;
  try {
    if (
      typeof error !== 'object' ||
      error === null ||
      !('name' in error) ||
      error.name !== OUTBOUND_REQUEST_REFUSED_NAME
    ) {
      return undefined;
    }
    refused = true;
    const reason: unknown = (error as { reason?: unknown }).reason;
    return typeof reason === 'string' ? reason : '';
  } catch {
    // Only the name decides: a refusal whose `reason` throws is still one.
    return refused ? '' : undefined;
  }
}

/**
 * Thrown by `IHttpClient.request()` when the server returns a non-2xx status.
 *
 * `TBody` is the parsed error payload. It defaults to `unknown`, so the bare
 * name `HttpClientError` keeps meaning exactly what it did and every existing
 * `catch (e) { if (e instanceof HttpClientError) … }` is unaffected. A
 * generated client narrows it through its own per-operation error guard, which
 * is how a document's declared 4xx schemas reach the caller — the throw site
 * itself cannot know which operation it is serving.
 *
 * @typeParam TBody - The parsed error response body.
 * @since 0.1.0
 */
export class HttpClientError<TBody = unknown> extends Error {
  public readonly status: number;
  public readonly headers: Headers;
  public readonly body: TBody;

  constructor(message: string, status: number, headers: Headers, body: TBody) {
    super(message);
    this.name = 'HttpClientError';
    this.status = status;
    this.headers = headers;
    this.body = body;
  }
}

/**
 * Thrown when the circuit breaker for the target origin is open.
 *
 * Named `ClientCircuitOpenError` (not `CircuitOpenError`) to avoid a barrel
 * collision with `@setu-ts/resilience-plugin`.
 *
 * @since 0.1.0
 */
export class ClientCircuitOpenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClientCircuitOpenError';
  }
}

/**
 * Thrown by `generateOpenApiClient()` with path/method diagnostics when the
 * OpenAPI document is malformed or contains unsupported constructs.
 *
 * @since 0.1.0
 */
export class OpenApiCodegenError extends Error {
  public readonly path: string | undefined;
  public readonly method: string | undefined;

  constructor(message: string, path?: string, method?: string) {
    super(message);
    this.name = 'OpenApiCodegenError';
    this.path = path;
    this.method = method;
  }
}

/**
 * Rejected by `IRealtimeClient.request()` when the server's acknowledgement did
 * not arrive within the request's deadline.
 *
 * The request stays settled: the client keeps no entry for the id, so a late
 * acknowledgement is not mistaken for another request's.
 *
 * @since 0.14.0
 */
export class RealtimeAckTimeoutError extends Error {
  /** The event whose acknowledgement did not arrive. */
  public readonly event: string;
  /** The deadline that elapsed, in milliseconds. */
  public readonly timeoutMs: number;

  constructor(event: string, timeoutMs: number) {
    super(`No acknowledgement for '${event}' arrived within ${timeoutMs} ms.`);
    this.name = 'RealtimeAckTimeoutError';
    this.event = event;
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Thrown by `IRealtimeClient.emit()` and rejected by every pending
 * `IRealtimeClient.request()` when the connection closed — a drop the client
 * will reconnect from, or an explicit `close()`. `emit()` throws it while the
 * client is not connected; `request()` rejects with it through its promise.
 *
 * @since 0.14.0
 */
export class RealtimeDisconnectedError extends Error {
  constructor(message = 'The realtime connection closed before the acknowledgement arrived.') {
    super(message);
    this.name = 'RealtimeDisconnectedError';
  }
}

/**
 * Rejected by `IRealtimeClient.request()` when the server answered with an
 * error reply. It carries the reply's status and title, not its `detail` or
 * `details`.
 *
 * @since 0.14.0
 */
export class RealtimeAckError extends Error {
  /** The HTTP status the server answered with. */
  public readonly status: number;
  /** The reason phrase the server disclosed for that status. */
  public readonly title: string;

  constructor(status: number, title: string) {
    super(`${status} ${title}`);
    this.name = 'RealtimeAckError';
    this.status = status;
    this.title = title;
  }
}
