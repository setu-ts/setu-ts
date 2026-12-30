/** Public contracts for the portable realtime WebSocket client. */

import type { IClientTiming } from '../http/contracts.ts';

/**
 * Open duration in milliseconds that resets either realtime client's reconnect budget.
 * @internal
 * @since 0.14.0
 */
export const STABLE_CONNECTION_MS = 5_000;

/** Lifecycle states a realtime client reports. */
export type RealtimeClientState = 'connecting' | 'open' | 'closed';

/** Minimal structural WebSocket surface used by the client. */
export interface IWebSocketTransport {
  /** Browser-compatible ready-state number (`0` connecting, `1` open). */
  readonly readyState: number;
  /**
   * When exposed by the transport, set to `'arraybuffer'` by the client.
   * @since 0.14.0
   */
  binaryType?: string;
  /** Open callback installed by the client. */
  onopen: ((event: Event) => void) | null;
  /** Message callback installed by the client. */
  onmessage: ((event: MessageEvent) => void) | null;
  /** Close callback installed by the client. */
  onclose: ((event: CloseEvent) => void) | null;
  /** Error callback installed by the client. */
  onerror: ((event: Event) => void) | null;
  /** Sends one text frame. */
  send(data: string): void;
  /** Closes the connection. */
  close(code?: number, reason?: string): void;
}

/** Injectable constructor seam for the global WebSocket. */
export type WebSocketFactory = (url: string) => IWebSocketTransport;

/** Bounded reconnect policy for a realtime connection. */
export interface RealtimeReconnectOptions {
  /**
   * Caps reconnect attempts for consecutive failed or short-lived (< 5 s) connections.
   * Omit for unlimited attempts.
   */
  readonly maxAttempts?: number;
  /** Initial reconnect delay in milliseconds. Defaults to 1,000. */
  readonly delayMs?: number;
  /** Maximum exponential reconnect delay in milliseconds. Defaults to 30,000. */
  readonly maxDelayMs?: number;
}

/** One parsed application message received from the server. */
export interface RealtimeMessage<TData = unknown> {
  /** Parsed text-frame payload. */
  readonly data: TData;
}

/**
 * Per-request options for {@linkcode IRealtimeClient.request}.
 *
 * @since 0.14.0
 */
export interface RealtimeRequestOptions {
  /**
   * Deadline for the server's acknowledgement, in milliseconds. Defaults to
   * `10_000`.
   *
   * Must be a positive integer no greater than 2147483647 (the largest timer
   * delay): a larger value is refused rather than silently clamped, because a
   * clamped deadline would fire earlier than the caller asked for.
   */
  readonly timeoutMs?: number;
}

/** Configuration for {@linkcode createRealtimeClient}. */
export interface RealtimeClientOptions<TIncoming = unknown> {
  /**
   * Absolute WebSocket endpoint URL, or a function called before every
   * connection whose answer is checked the same way at each one. A throw, a
   * rejection or an unacceptable answer fails that connection: it is reported
   * through `onError` and reconnected as usual, and no socket is opened if
   * the client was closed while the answer was pending. A string keeps the
   * first socket synchronous.
   */
  readonly url: string | (() => string | Promise<string>);
  /** Room name re-applied to the URL on every connection. */
  readonly room?: string;
  /** Query-string key for {@linkcode RealtimeClientOptions.room}. Defaults to `'room'`. */
  readonly roomParameter?: string;
  /** Application heartbeat text to suppress and send back. Defaults to `'ping'`. */
  readonly heartbeatPayload?: string;
  /** Injectable constructor seam. Defaults to global WebSocket. */
  readonly webSocket?: WebSocketFactory;
  /** Injectable clock and sleep seam. Defaults to `createDefaultClientTiming()`. */
  readonly timing?: IClientTiming;
  /** Reconnect policy following an unrequested close. */
  readonly reconnect?: RealtimeReconnectOptions;
  /** Optional external signal that permanently closes the client. */
  readonly signal?: AbortSignal;
  /** Parses a non-heartbeat text frame. Defaults to `JSON.parse`. */
  readonly parse?: (data: string) => TIncoming | Promise<TIncoming>;
  /** Receives parsed application messages in arrival order. */
  readonly onMessage: (message: RealtimeMessage<TIncoming>) => unknown | Promise<unknown>;
  /**
   * Receives binary frames as ArrayBuffers in arrival order with application messages.
   * If omitted, a binary frame is reported through `onError`.
   * @since 0.14.0
   */
  readonly onBinary?: (data: ArrayBuffer) => unknown | Promise<unknown>;
  /**
   * Receives socket errors, a transport factory that throws while connecting,
   * text parsing errors, unsupported frames, failed Blob reads, binary frames
   * received without an `onBinary` handler, an `onMessage` or `onBinary` that
   * throws, and a heartbeat reply whose send fails.
   */
  readonly onError?: (error: unknown) => unknown | Promise<unknown>;
  /** Receives lifecycle transitions. */
  readonly onStateChange?: (state: RealtimeClientState) => unknown | Promise<unknown>;
}

/** A running realtime WebSocket client. */
export interface IRealtimeClient<TOutgoing = unknown> {
  /** Current lifecycle state. */
  readonly state: RealtimeClientState;
  /** Serializes non-string values as JSON and sends a text frame. */
  send(message: TOutgoing): void;
  /**
   * Sends a fire-and-forget event: `{ event, data }` with no correlation id, so
   * the server replies nothing.
   *
   * @param event - The event name a gateway's `@OnMessage(event)` handles
   * @param data - The payload; omitted from the frame when `undefined`
   * @throws {TypeError} Synchronously, if `event` is empty — no gateway can
   *   hold it
   * @throws {TypeError} If `data` cannot be serialized — a cycle, or a BigInt
   * @throws {RealtimeDisconnectedError} If the client is not connected
   * @since 0.14.0
   */
  emit(event: string, data?: unknown): void;
  /**
   * Sends an event that asks for a reply, and resolves with the reply's `data`.
   *
   * The correlation id is generated per client — prefixed (`r1`, `r2`, …) and
   * never reset, not even on a reconnect — and a reply is matched to its
   * request by that id and the reply shape (`{ id, data? }` or
   * `{ id, error }`, no `event`) together, so an application message that
   * happens to number its own ids still reaches `onMessage`. The deadline
   * rejects the promise and drops the entry, and a reply that arrives after
   * that is dropped too, never delivered to `onMessage`.
   *
   * @param event - The event name a gateway's `@OnMessage(event)` handles
   * @param data - The payload; omitted from the frame when `undefined`
   * @param options - The request's deadline
   * @returns The acknowledgement's `data`
   * @throws {RangeError} Through the promise, if `timeoutMs` is outside the timer range
   * @throws {TypeError} Through the promise, if `event` is empty — no gateway
   *   can hold it — or `data` cannot be serialized (a cycle, or a BigInt)
   * @throws {RealtimeAckTimeoutError} Through the promise, if no reply arrives
   *   within `timeoutMs`
   * @throws {RealtimeAckError} Through the promise, if the server answered with
   *   an error reply; it carries the disclosed `status` and `title` — `404`
   *   when no handler on the route takes the event
   * @throws {RealtimeDisconnectedError} Through the promise, if the client is
   *   not connected, or the connection closes first
   * @since 0.14.0
   */
  request(event: string, data?: unknown, options?: RealtimeRequestOptions): Promise<unknown>;
  /**
   * Subscribes to a server push — a `{ event, data }` frame sent with
   * `sendEvent` on the server.
   *
   * A frame naming an event no listener covers is not consumed: it reaches the
   * existing `onMessage` path, so an application's own `{ event, data }` message
   * shape keeps working.
   *
   * @param event - The event name the server pushes
   * @param handler - Receives the push's `data`; its own throw is reported
   *   through `onError`
   * @returns An unsubscribe function, safe to call more than once
   * @since 0.14.0
   */
  on(event: string, handler: (data: unknown) => unknown | Promise<unknown>): () => void;
  /** Stops future reconnect attempts and closes the active socket. */
  close(code?: number, reason?: string): void;
}
