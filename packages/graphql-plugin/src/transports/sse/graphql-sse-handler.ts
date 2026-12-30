/**
 * GraphQL-over-SSE handler (distinct-connections mode).
 *
 * Built on M42's {@linkcode IResponse.stream()} — needs no other plugin.
 * Validation errors are sent INSIDE the accepted SSE stream as `next` events
 * (not as 400 responses) per the graphql-sse protocol.
 *
 * @module
 * @since 0.3.0
 */

import type {
  GraphqlOperationContext,
  GraphqlRequestParams,
  HandlerResult,
  IGraphqlService,
  IRequestContext,
  IResponse,
  IRuntimeServices,
  RouteHandler,
} from '@setu-ts/common';
import type { ApqResolveResult, IApqResolver } from '../../apq/apq-resolver.ts';
import { bodyRefusalOf } from '../../http/body-refusal.ts';
import { isJsonContentType } from '../../http/json-content-type.ts';
import type { ParseError } from '../../http/request-parser.ts';
import { parseGetQuery, parseRequestMembers } from '../../http/request-parser.ts';
import type { ActiveSource, ActiveSources } from '../active-sources.ts';
import { encodeSseComment, encodeSseComplete, encodeSseEvent } from './sse-frame.ts';

/**
 * Create an SSE route handler supporting both GET and POST (C7).
 *
 * @param graphqlService - The GraphQL service
 * @param runtime - Runtime services, for the keep-alive timer
 * @param heartbeatMs - Milliseconds between keep-alive comments (0 disables)
 * @param apqResolver - APQ resolver for persisted queries; `null` when APQ is off
 * @param activeSources - The registry shutdown uses to end live streams; absent
 *   when subscriptions are configured without one
 * @returns POST and GET route handlers
 */
export function createSseHandler(
  graphqlService: IGraphqlService,
  runtime: IRuntimeServices,
  heartbeatMs: number = 0,
  apqResolver: IApqResolver | null = null,
  activeSources?: ActiveSources,
): { post: RouteHandler; get: RouteHandler } {
  return {
    post: async (ctx: IRequestContext): Promise<HandlerResult> => {
      return await handleSseRequest(
        ctx,
        ctx.response,
        graphqlService,
        runtime,
        heartbeatMs,
        apqResolver,
        activeSources,
      );
    },
    get: async (ctx: IRequestContext): Promise<HandlerResult> => {
      return await handleSseGet(
        ctx,
        ctx.response,
        graphqlService,
        runtime,
        heartbeatMs,
        apqResolver,
        activeSources,
      );
    },
  };
}

async function handleSseRequest(
  ctx: IRequestContext,
  response: IResponse,
  graphqlService: IGraphqlService,
  runtime: IRuntimeServices,
  heartbeatMs: number,
  apqResolver: IApqResolver | null,
  activeSources?: ActiveSources,
): Promise<HandlerResult> {
  // Refuse a non-JSON body BEFORE reading it, with the HTTP route's own rule
  // and 415. A `text/plain` or form POST is a CORS simple request: answering it
  // let a cross-site page run a mutation with the victim's cookies. It is a
  // transport failure, so it is buffered rather than put in-stream, as the
  // graphql-sse reference handler does.
  if (!isJsonContentType(ctx.request.headers.get('content-type'))) {
    return sendBufferedError(response, 415, {
      errors: [
        {
          message: 'Unsupported media type. Expected application/json',
          extensions: { code: 'UNSUPPORTED_MEDIA_TYPE' },
        },
      ],
    });
  }

  // Parse body
  let body: unknown;
  try {
    body = await ctx.request.json();
  } catch (e) {
    // Transport failure — buffered HTTP error.
    //
    // A REFUSED body is reported as the refusal, not as bad JSON (V5-1):
    // since M90a this read can reject with a framework refusal carrying its
    // own status, and the `maxBodyBytes` cap rejects with a 413-hinted error
    // that was being answered `400 INVALID_JSON`.
    const encoder = new TextEncoder();
    const refusal = bodyRefusalOf(e);
    if (refusal !== null) {
      response.status(refusal.status);
      response.header('Content-Type', 'application/json');
      return response.send(
        encoder.encode(
          JSON.stringify({
            errors: [{ message: refusal.message, extensions: { code: refusal.code } }],
          }),
        ),
      );
    }
    response.status(400);
    response.header('Content-Type', 'application/json');
    return response.send(
      encoder.encode(
        JSON.stringify({
          errors: [{ message: 'Invalid JSON body', extensions: { code: 'INVALID_JSON' } }],
        }),
      ),
    );
  }

  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    response.status(400);
    response.header('Content-Type', 'application/json');
    const encoder = new TextEncoder();
    return response.send(
      encoder.encode(
        JSON.stringify({
          errors: [
            {
              message: 'Request body must be a JSON object',
              extensions: { code: 'BAD_REQUEST' },
            },
          ],
        }),
      ),
    );
  }

  const obj = body as Record<string, unknown>;

  // Request members are parsed by the same parser the HTTP route uses, so a
  // `variables`, `extensions` or `operationName` of the wrong type is refused
  // with the same message and code — as a buffered 400, before any stream.
  let members: Omit<GraphqlRequestParams, 'query'>;
  try {
    members = parseRequestMembers(obj);
  } catch (error) {
    const { message, code } = error as ParseError;
    return sendBufferedError(response, 400, {
      errors: [{ message, extensions: { code } }],
    });
  }

  // Build params — APQ may supply query
  const params: GraphqlRequestParams = {
    query: typeof obj.query === 'string' ? obj.query : '',
    ...members,
  };

  // If query is missing and no extensions.persistedQuery, that is a transport failure
  if (!params.query && !params.extensions) {
    response.status(400);
    response.header('Content-Type', 'application/json');
    const encoder = new TextEncoder();
    return response.send(
      encoder.encode(
        JSON.stringify({
          errors: [{ message: 'Query is required', extensions: { code: 'BAD_REQUEST' } }],
        }),
      ),
    );
  }

  // Resolve APQ before subscribe — C6: resolve unconditionally so the
  // query+hash verify+persist path also works (cache gets warmed via SSE POST).
  if (apqResolver !== null) {
    const apqResult: ApqResolveResult = await apqResolver.resolve({
      query: params.query,
      ...(params.extensions !== undefined ? { extensions: params.extensions } : {}),
    });
    if (!apqResult.ok) {
      // A persisted-query miss is a GraphQL REQUEST error, not a transport
      // failure, so it belongs inside the accepted event stream — a `400` here
      // makes the user agent fail the connection and leaves native
      // `EventSource` with nothing readable, which is the whole reason
      // validation errors are reported in-stream.
      return streamSseError(response, {
        errors: [{ message: apqResult.message, extensions: { code: apqResult.code } }],
      });
    }
    params.query = apqResult.query;
  }

  return streamSseResult(
    ctx,
    response,
    graphqlService,
    runtime,
    heartbeatMs,
    params,
    activeSources,
  );
}

async function handleSseGet(
  ctx: IRequestContext,
  response: IResponse,
  graphqlService: IGraphqlService,
  runtime: IRuntimeServices,
  heartbeatMs: number,
  apqResolver: IApqResolver | null,
  activeSources?: ActiveSources,
): Promise<HandlerResult> {
  const query = ctx.query.query;
  if (typeof query !== 'string' || query.length === 0) {
    // Transport failure — no query parameter
    response.status(400);
    response.header('Content-Type', 'application/json');
    const encoder = new TextEncoder();
    return response.send(
      encoder.encode(
        JSON.stringify({
          errors: [{ message: 'Query parameter is required', extensions: { code: 'BAD_REQUEST' } }],
        }),
      ),
    );
  }

  // Members come from the same parser the HTTP GET route uses: a `variables`,
  // `extensions` or `operationName` of the wrong type is refused with the same
  // message and code instead of being ignored, and an EMPTY `variables=` or
  // `extensions=` counts as absent.
  let params: GraphqlRequestParams;
  try {
    params = parseGetQuery(ctx.query as Record<string, string | string[]>);
  } catch (error) {
    const { message, code } = error as ParseError;
    return sendBufferedError(response, 400, {
      errors: [{ message, extensions: { code } }],
    });
  }

  // Resolve APQ if query is a hash-only request
  if (apqResolver !== null) {
    const apqResult: ApqResolveResult = await apqResolver.resolve({
      query: params.query,
      ...(params.extensions !== undefined ? { extensions: params.extensions } : {}),
    });
    if (!apqResult.ok) {
      // Delivered in-stream for the same reason as the POST path above.
      return streamSseError(response, {
        errors: [{ message: apqResult.message, extensions: { code: apqResult.code } }],
      });
    }
    params.query = apqResult.query;
  }

  return streamSseResult(
    ctx,
    response,
    graphqlService,
    runtime,
    heartbeatMs,
    params,
    activeSources,
  );
}

/**
 * Answer a transport failure as a buffered JSON response, before any stream.
 *
 * @param response - The response builder
 * @param status - The HTTP status
 * @param body - The `{ errors }` body to send
 * @returns The buffered handler result
 */
function sendBufferedError(
  response: IResponse,
  status: number,
  body: { errors?: readonly unknown[] },
): HandlerResult {
  response.status(status);
  response.header('Content-Type', 'application/json');
  return response.send(new TextEncoder().encode(JSON.stringify(body)));
}

/**
 * Answer a GraphQL request error inside an accepted event stream.
 *
 * One `next` carrying the errors, then the `complete` terminator — the shape
 * the graphql-sse protocol requires for anything that fails before execution.
 *
 * @param response - The response builder
 * @param result - The error result to deliver
 * @returns The streaming handler result
 */
function streamSseError(
  response: IResponse,
  result: { errors: Array<{ message: string; extensions?: Record<string, unknown> }> },
): HandlerResult {
  response.status(200);
  response.header('Content-Type', 'text/event-stream');
  response.header('Cache-Control', 'no-cache');
  response.header('Connection', 'keep-alive');

  const controller = new StreamController();
  controller.enqueue(encodeSseEvent(result));
  controller.enqueue(encodeSseComplete());
  controller.close();
  return response.stream(controller.readable);
}

/**
 * Shared SSE streaming logic for both POST and GET.
 */
async function streamSseResult(
  ctx: IRequestContext,
  response: IResponse,
  graphqlService: IGraphqlService,
  runtime: IRuntimeServices,
  heartbeatMs: number,
  params: GraphqlRequestParams,
  activeSources?: ActiveSources,
): Promise<HandlerResult> {
  // Build operation context (SSE path supplies requestContext)
  const context: GraphqlOperationContext = {
    requestContext: ctx,
  };

  // Call service.subscribe
  const outcome = await graphqlService.subscribe(params, context);

  // A mutation over GET (or HEAD) is refused 405 by the shared operation check.
  // That is a method failure, not a GraphQL request error, so it is answered
  // buffered with `Allow: POST` like the HTTP route — never as a 200 stream.
  if (outcome.kind === 'error' && outcome.status === 405) {
    response.header('Allow', 'POST');
    return sendBufferedError(response, 405, outcome.result);
  }

  // Open the stream — even for errors, the protocol requires the stream
  response.status(200);
  response.header('Content-Type', 'text/event-stream');
  response.header('Cache-Control', 'no-cache');
  response.header('Connection', 'keep-alive');

  const controller = new StreamController({ signal: ctx.signal });

  // Handle outcome
  if (outcome.kind === 'error') {
    // GraphQL request error: emit inside stream as next + complete (C4)
    controller.enqueue(encodeSseEvent(outcome.result));
    controller.enqueue(encodeSseComplete());
    controller.close();
  } else if (outcome.kind === 'single') {
    // Query/mutation: one next, then complete
    controller.enqueue(encodeSseEvent(outcome.result));
    controller.enqueue(encodeSseComplete());
    controller.close();
  } else {
    // Stream: pump async iterable
    // Fire-and-forget — the pump cleans up on abort, on cancel, and on
    // normal completion.
    void pumpStream(controller, outcome.stream, runtime, heartbeatMs, ctx.signal, activeSources);
  }

  return response.stream(controller.readable);
}

/**
 * Pump an async iterable into a stream controller with optional heartbeat.
 *
 * The pump takes the next event from the source only when the reader has room
 * (`controller.ready()`), so a reader that falls behind holds the source back
 * instead of building an unbounded queue — while `enqueue` itself never drops
 * a `next`, error, or `complete` frame.
 */
async function pumpStream(
  controller: StreamController,
  stream: AsyncIterable<unknown>,
  runtime: IRuntimeServices,
  heartbeatMs: number,
  signal: AbortSignal | undefined,
  activeSources?: ActiveSources,
): Promise<void> {
  const heartbeatTimer =
    heartbeatMs > 0
      ? runtime.setInterval(() => {
          if (signal?.aborted || controller.closed) {
            return;
          }
          // A comment is skipped while the reader has no room for it.
          if (!controller.hasRoom) {
            return;
          }
          controller.enqueue(encodeSseComment());
        }, heartbeatMs)
      : null;

  // Release the source exactly once, and never let that release escape.
  //
  // Both matter because this pump is started fire-and-forget: a rejection from
  // `return()` — a DB cursor whose close fails, a generator with a throwing
  // `finally` — has nowhere to go and would surface as an unhandled rejection.
  // The abort path reaches this twice (the listener, then the `finally` after
  // the loop breaks on `signal.aborted`), and shutdown reaches it through the
  // registry: `releasing` memoizes the in-flight promise so every caller
  // awaits the SAME close instead of starting a second `return()`.
  let iteratorReturn: (() => Promise<unknown>) | undefined;
  let releasing: Promise<void> | undefined;
  const releaseIterator = (): Promise<void> => {
    if (releasing !== undefined) {
      return releasing;
    }
    // Not remembered: a stream that ended before its iterator exists still
    // needs the release at the end of the pump.
    const close = iteratorReturn;
    if (close === undefined) return Promise.resolve();
    releasing = (async () => {
      try {
        await close();
      } catch {
        // The stream is already finished for the client; a failed release is
        // the producer's problem and must not become an unhandled rejection.
      }
      // Here too: a source whose pending pull never settles keeps the pump open.
      activeSources?.remove(source);
    })();
    return releasing;
  };

  // Proactive abort listener so an idle subscription source is cancelled
  // promptly on disconnect (not only when the next value arrives). The same
  // callback is what a cancelled stream runs, which covers a source that is
  // idle — the abort signal alone never reaches that case.
  const abortListener = () => {
    // The promise cannot reject: `releaseIterator` catches its own failure.
    void releaseIterator();
  };
  signal?.addEventListener('abort', abortListener, { once: true });
  controller.registerOnCancel(abortListener);

  const source: ActiveSource = {
    // Shutdown ends the stream with its `complete` frame; the pump's own
    // finalizers below no-op once the controller is closed.
    end: () => {
      controller.enqueue(encodeSseComplete());
      controller.close();
    },
    release: () => releaseIterator(),
  };
  activeSources?.add(source);

  try {
    const iterator = stream[Symbol.asyncIterator]();
    iteratorReturn =
      typeof iterator.return === 'function' ? iterator.return.bind(iterator) : undefined;
    while (true) {
      if (signal?.aborted || controller.closed) {
        break;
      }
      // Room first: the next event is taken from the source only when the
      // reader can take it. The wait settles too on close, cancel, or abort,
      // and the check above then ends the loop.
      await controller.ready();
      if (signal?.aborted || controller.closed) {
        break;
      }
      const { done, value } = await iterator.next();
      if (done) {
        break;
      }
      controller.enqueue(encodeSseEvent(value));
    }
    controller.enqueue(encodeSseComplete());
    controller.close();
  } catch {
    // The service already turns a source failure into a final MASKED payload,
    // so reaching here means the iterator itself misbehaved. The message is
    // deliberately generic rather than `err.message`, which would publish
    // internals the HTTP path masks.
    controller.enqueue(
      encodeSseEvent({
        errors: [
          {
            message: 'Internal server error',
            extensions: { code: 'INTERNAL_SERVER_ERROR' },
          },
        ],
      }),
    );
    controller.enqueue(encodeSseComplete());
    controller.close();
  } finally {
    if (heartbeatTimer !== null) {
      runtime.clearInterval(heartbeatTimer);
    }
    signal?.removeEventListener('abort', abortListener);
    // Tracked until the release has settled, so a shutdown that starts
    // meanwhile still waits for it.
    await releaseIterator();
    activeSources?.remove(source);
  }
}

/**
 * A stream controller wrapping a ReadableStream, with room-aware signalling
 * for the pump: `ready()` resolves when the reader has taken enough for the
 * next event, and the `cancel` hook reaches the pump's source release.
 */
class StreamController {
  #controller!: ReadableStreamDefaultController<Uint8Array>;
  #closed = false;
  #onCancel: (() => void) | undefined;
  #awaken: (() => void) | undefined;
  #ready: Promise<void>;
  readonly readable: ReadableStream<Uint8Array>;

  constructor(options: { signal?: AbortSignal } = {}) {
    this.#ready = new Promise<void>((resolve) => {
      this.#awaken = resolve;
    });
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.#controller = controller;
      },
      // The stream calls `pull` whenever it has room for another chunk. Each
      // call releases a pump waiting on `ready()`; the first call, at
      // construction, releases nobody and is harmlessly absorbed.
      pull: () => {
        this.#settle();
      },
      // A consumer that goes away cancels the stream. Without this hook the
      // pump keeps producing into a dead controller, and every `enqueue`
      // throws `TypeError: Invalid state` out of a fire-and-forget promise.
      cancel: () => {
        this.#closed = true;
        this.#settle();
        this.#onCancel?.();
      },
    });
    this.readable = stream;
    // The request ending releases a pump that is waiting for room; the pump
    // re-checks the signal and exits.
    options.signal?.addEventListener('abort', () => this.#settle(), { once: true });
  }

  /** Releases a waiting pump; the next `ready()` arms a fresh wait. */
  #settle(): void {
    const awaken = this.#awaken;
    this.#awaken = undefined;
    awaken?.();
  }

  /**
   * Sets the callback the stream's `cancel` hook runs — the pump's source
   * release. Called by the pump before the readable leaves this module.
   */
  registerOnCancel(onCancel: () => void): void {
    this.#onCancel = onCancel;
  }

  /** Whether the stream is finished — closed here, or cancelled downstream. */
  get closed(): boolean {
    return this.#closed;
  }

  /** Whether the reader has taken enough that another chunk has room. */
  get hasRoom(): boolean {
    // `null` once the stream has failed, `0` once it is closed.
    return !this.#closed && (this.#controller.desiredSize ?? 0) > 0;
  }

  /**
   * Resolves when the stream has room for the next event: at once when
   * `desiredSize > 0`, otherwise on the next `pull`, on close or cancel, or
   * when the request aborts.
   */
  ready(): Promise<void> {
    if (this.hasRoom) {
      return Promise.resolve();
    }
    if (this.#awaken === undefined) {
      this.#ready = new Promise<void>((resolve) => {
        this.#awaken = resolve;
      });
    }
    return this.#ready;
  }

  enqueue(chunk: Uint8Array): void {
    if (this.#closed) {
      return;
    }
    // NOTE: a hand-rolled `desiredSize` backpressure check here would silently
    // drop the second frame of every stream — a fresh `ReadableStream` (no
    // queuing strategy) has `desiredSize === 1`, so the FIRST enqueue drops it
    // to 0 and the `complete` frame that must follow a `next` is skipped. The
    // graphql-sse protocol REQUIRES that terminator, and native `EventSource`
    // never fires its listener without it. Backpressure is applied by the
    // pump waiting on `ready()` before each pull, never by dropping protocol
    // frames here.
    this.#controller.enqueue(chunk);
  }

  close(): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    // Release a pump waiting for room, so it can observe the close and end.
    this.#settle();
    this.#controller.close();
  }
}
