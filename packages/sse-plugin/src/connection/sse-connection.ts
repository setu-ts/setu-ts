/**
 * Per-connection SSE streaming lifecycle.
 *
 * Owns the `ReadableStream`, captures its controller, sets SSE headers, calls
 * `ctx.response.stream(rs)` to obtain the `HandlerResult`, and manages
 * heartbeat/cleanup backed by `IRuntimeServices`.
 *
 * @module
 * @since 0.1.0
 */

import type {
  HandlerResult,
  IRequestContext,
  IRuntimeServices,
  ISseConnection as IConn,
  SseMessage,
  TimerHandle,
} from '@setu-ts/common';
import { optionChecks, withHttpStatusHint } from '@setu-ts/common';
import { encodeSseComment, encodeSseMessage } from '../utils/sse-frame.ts';
import { SSE_HWM_BYTES, SSE_MAX_BACKLOG_BYTES } from '../channels/channel-registry.ts';
import { realtimeObserverOf } from '../diagnostics/realtime-observations.ts';

/**
 * Why a connection closed, for M98l observation only: `backpressure` is the
 * backlog guard, `error` an enqueue that threw, `normal` everything else. The
 * category is the only thing that reaches the collector.
 */
type CloseCause = 'normal' | 'backpressure' | 'error';

const checks = optionChecks('sse-plugin');

/** Ends the stream of a client that reads too slowly. The kernel logs it as the client's fault. */
function slowClientError(): Error {
  const detail = 'SSE closed for a client that reads too slowly';
  return withHttpStatusHint(new Error(detail), { status: 408, title: 'Request Timeout', detail });
}

/**
 * Decodes a `Last-Event-ID` header value that arrived as one character per
 * byte into the UTF-8 text those bytes encode (`é` arrives as two characters).
 *
 * A value with a character above one byte, or bytes that are not valid UTF-8,
 * was not sent this way and is kept as it came. ASCII values are unchanged.
 *
 * @param value - The header value as the runtime handed it over
 * @returns The decoded value, or the value as it came
 */
function decodeLastEventId(value: string): string {
  const bytes = new Uint8Array(value.length);
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code > 0xff) return value;
    bytes[index] = code;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return value;
  }
}

/**
 * Reads the client's `Last-Event-ID` header, decoded from its bytes.
 *
 * @param ctx - The request the stream is written to
 * @returns The header value, or `null` when it is absent
 */
function readLastEventId(ctx: IRequestContext): string | null {
  const value = ctx.request.headers.get('last-event-id');
  return value === null ? null : decodeLastEventId(value);
}

/**
 * Implements {@linkcode IConn}.
 *
 * @since 0.1.0
 */
export class SseConnection implements IConn {
  readonly id: string;
  readonly lastEventId: string | null;
  #isOpen = true;
  #controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  #heartBeatHandle: TimerHandle | null = null;
  readonly #encoder = new TextEncoder();
  readonly #onClosed: () => void;
  readonly #runtime: IRuntimeServices;

  /** The `HandlerResult` obtained from `ctx.response.stream()` — set in constructor. */
  declare readonly result: HandlerResult;

  /**
   * @param ctx - The request the stream is written to
   * @param runtime - Runtime services, for the id and the heartbeat timer
   * @param heartbeatMs - Heartbeat interval: a whole number of milliseconds from
   *   0 to 2147483647; left out or `0` creates no timer
   * @param retryMs - Reconnect delay: a whole number of milliseconds from 0 to
   *   2147483647; left out sends no `retry:` field
   * @param onClosed - Called once, when the connection closes
   * @throws {RangeError} When `heartbeatMs` or `retryMs` is outside its range;
   *   refused before the stream is created or a header is set
   */
  constructor(
    ctx: IRequestContext,
    runtime: IRuntimeServices,
    heartbeatMs: number | undefined,
    retryMs: number | undefined,
    onClosed: () => void,
  ) {
    // The plugin's own rule, so a connection built directly refuses the
    // intervals the plugin refuses.
    const beat = checks.timerMs('heartbeatMs', heartbeatMs, { zero: true });
    const retry = checks.timerMs('retryMs', retryMs, { zero: true });
    this.id = runtime.uuid();
    this.lastEventId = readLastEventId(ctx);
    this.#onClosed = onClosed;
    this.#runtime = runtime;

    // Build ReadableStream with byte-length backpressure strategy, capturing
    // controller via underlying source start/cancel handlers.
    let captured: ReadableStreamDefaultController<Uint8Array> | null = null;
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- required for ReadableStream cancel() callback binding
    const cancelBound = this;
    const stream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          captured = controller;
        },
        cancel(reason) {
          // Stream cancelled by consumer WITHOUT abort signal — run cleanup.
          cancelBound.#handleStreamCancel(reason);
        },
      },
      new ByteLengthQueuingStrategy({ highWaterMark: SSE_HWM_BYTES }),
    );
    this.#controller = captured;

    // No `connection` header: the server answers what the client asked for.
    ctx.response
      .header('content-type', 'text/event-stream')
      .header('cache-control', 'no-cache')
      .header('x-accel-buffering', 'no');

    // Obtain the HandlerResult — the stream body is NOT consumed here.
    Object.defineProperty(this, 'result', {
      value: ctx.response.stream(stream),
      enumerable: false,
      writable: false,
    });

    // Abort-driven cleanup (§3.3) — fires on client disconnect.
    ctx.signal.addEventListener('abort', () => this.#cleanup(), { once: true });

    // Heartbeat via runtime.setInterval (§3.4). `0` turns it off.
    if (beat !== undefined && beat > 0) {
      this.#heartBeatHandle = runtime.setInterval(() => {
        if (this.#isOpen) {
          this.comment('heartbeat');
        }
      }, beat);
    }

    // Initial retry frame: enqueue raw `retry: <ms>\n\n` as the very first bytes.
    if (retry !== undefined) {
      this.#enqueue(() => `retry: ${retry}\n\n`);
    }
  }

  get isOpen(): boolean {
    return this.#isOpen;
  }

  /**
   * Enqueue an encoded SSE message.
   *
   * Once the connection is closed this does nothing — no throw, nothing
   * written; check {@linkcode isOpen} before sending.
   *
   * @param msg - The message to encode and send
   * @throws {TypeError} If the message cannot be encoded (see SseMessage)
   */
  send(msg: SseMessage): void {
    this.#enqueue(() => encodeSseMessage(msg));
  }

  /**
   * Enqueue a plain-text comment frame (`: <text>\n\n` for a single-line text).
   *
   * Once the connection is closed this does nothing — no throw, nothing
   * written; check {@linkcode isOpen} before sending.
   *
   * @param text - The comment text
   */
  comment(text: string): void {
    this.#enqueue(() => encodeSseComment(text));
  }

  /** Close the connection (idempotent). */
  close(): void {
    this.#cleanup();
  }

  /** Internal enqueue with backpressure guard (§3.6). */
  #enqueue(frame: () => string): void {
    if (!this.#isOpen || !this.#controller) return;

    // Backpressure check (§3.6).
    // M98l: every frame this path writes — a message, a comment, a heartbeat
    // — is counted here, once. Only the outcome reaches the collector.
    const encoded = this.#encoder.encode(frame());
    const observer = realtimeObserverOf(this);
    const desired = this.#controller.desiredSize;
    if (desired !== null && desired < -SSE_MAX_BACKLOG_BYTES) {
      // Fail-fast: close the connection when backlog exceeds 1 MiB.
      observer?.observe('send', false);
      this.#cleanup('backpressure');
      return;
    }

    try {
      this.#controller.enqueue(encoded);
    } catch {
      observer?.observe('send', false);
      // Controller already closed.
      if (this.#isOpen) {
        this.#cleanup('error');
      }
      return;
    }
    observer?.observe('send', true);
  }

  /** Called when the stream is cancelled by the consumer. */
  #handleStreamCancel(_reason?: unknown): void {
    this.#cleanup();
  }

  /**
   * Idempotent cleanup (§3.3).
   *
   * @param cause - Why the connection closed; read only by M98l observation
   */
  #cleanup(cause: CloseCause = 'normal'): void {
    if (!this.#isOpen) return;
    this.#isOpen = false;
    realtimeObserverOf(this)?.observe('close', cause === 'normal', cause === 'backpressure');

    // Clear heartbeat interval.
    if (this.#heartBeatHandle !== null) {
      this.#runtime.clearInterval(this.#heartBeatHandle);
      this.#heartBeatHandle = null;
    }

    // Prune from the live set, the channels and the hub links BEFORE the stream
    // ends: ending it can end the request that owns the link's socket, and only
    // that request can close it.
    try {
      this.#onClosed();
    } finally {
      if (this.#controller) {
        try {
          if (cause === 'backpressure') this.#controller.error(slowClientError());
          else this.#controller.close();
        } catch {
          // Already closed.
        }
        this.#controller = null;
      }
    }
  }
}
