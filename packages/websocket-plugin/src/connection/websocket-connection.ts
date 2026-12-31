/**
 * {@linkcode WebSocketConnection} — the application-facing view of one live
 * socket, wrapping the runtime-agnostic {@linkcode IWebSocketTransport} the
 * HTTP adapter produced.
 *
 * @module
 * @since 0.1.0
 */

import type {
  IWebSocketConnection,
  IWebSocketTransport,
  WebSocketReadyState,
} from '@setu-ts/common';
import { ConnectionNotOpenError } from '../errors/connection-not-open.ts';
import { stringifyPayload } from './json-payload.ts';
import { realtimeObserverOf } from '../diagnostics/realtime-observations.ts';

interface IConnectionLifecycle {
  readonly maxBufferedBytes: number;
  /** The application or the plugin asked to close, also when the peer closed first. */
  onClosing(): void;
  onSlowClient(): void;
}

const lifecycles = new WeakMap<WebSocketConnection, IConnectionLifecycle>();
const protocolPings = new WeakMap<WebSocketConnection, () => void>();

/** Sets the service callbacks for a connection. */
export function attachConnectionLifecycle(
  conn: WebSocketConnection,
  lifecycle: IConnectionLifecycle,
): void {
  lifecycles.set(conn, lifecycle);
}

/** Returns a protocol ping when the connection's transport supports one. */
export function protocolPingOf(conn: WebSocketConnection): (() => void) | undefined {
  return protocolPings.get(conn);
}

/**
 * A live WebSocket connection.
 *
 * Tracks the monotonic timestamp of the last inbound frame so the heartbeat
 * sweeper can find idle peers, and refuses writes once closed rather than
 * failing deep inside a platform socket.
 *
 * @since 0.1.0
 */
export class WebSocketConnection implements IWebSocketConnection {
  readonly #transport: IWebSocketTransport;
  readonly #id: string;
  readonly #path: string;
  readonly #data = new Map<string, unknown>();
  readonly #heartbeat: boolean;
  #closing = false;
  #closed = false;
  #lastSeenAt: number;

  /**
   * Bytes accepted by send and still waiting to be written.
   * @since 0.15.0
   */
  declare readonly bufferedAmount?: number;

  /**
   * Creates a connection.
   *
   * @param id - Unique connection ID (from `runtime.uuid()`)
   * @param path - The path the connection was opened on
   * @param transport - The runtime-agnostic socket
   * @param now - The current monotonic timestamp (`runtime.hrtime()`)
   * @param heartbeat - Whether this connection participates in the heartbeat sweep
   */
  constructor(
    id: string,
    path: string,
    transport: IWebSocketTransport,
    now: number,
    heartbeat: boolean = true,
  ) {
    this.#id = id;
    this.#path = path;
    this.#transport = transport;
    this.#lastSeenAt = now;
    this.#heartbeat = heartbeat;
    if (transport.ping !== undefined) protocolPings.set(this, () => this.#write());
    if ('bufferedAmount' in transport) {
      Object.defineProperty(this, 'bufferedAmount', { get: () => transport.bufferedAmount });
    }
  }

  /**
   * Whether the shared heartbeat sweeper should include this connection.
   * When `false`, the sweeper skips both the payload send and idle eviction.
   */
  get participatesInHeartbeat(): boolean {
    return this.#heartbeat;
  }

  get id(): string {
    return this.#id;
  }

  get path(): string {
    return this.#path;
  }

  get data(): Map<string, unknown> {
    return this.#data;
  }

  get readyState(): WebSocketReadyState {
    return this.#closed ? 'closed' : this.#transport.readyState;
  }

  get isOpen(): boolean {
    return !this.#closed && !this.#closing && this.#transport.readyState === 'open';
  }

  /**
   * The monotonic timestamp of the most recent inbound frame. Compared against
   * another `runtime.hrtime()` reading — never against a wall clock.
   */
  get lastSeenAt(): number {
    return this.#lastSeenAt;
  }

  /**
   * Records that a frame arrived, resetting the idle countdown.
   *
   * @param now - The current monotonic timestamp (`runtime.hrtime()`)
   */
  touch(now: number): void {
    this.#lastSeenAt = now;
  }

  send(data: string | Uint8Array): void {
    this.#write(data);
  }

  #write(data?: string | Uint8Array): void {
    const observer = realtimeObserverOf(this);
    try {
      if (!this.isOpen) throw new ConnectionNotOpenError(this);
      if (data === undefined) this.#transport.ping?.();
      else this.#transport.send(data);
    } catch (error) {
      observer?.observe('send', false);
      throw error;
    }
    observer?.observe('send', true);
    this.#checkBufferedAmount();
  }

  #checkBufferedAmount(): void {
    const lifecycle = lifecycles.get(this);
    if (lifecycle === undefined || lifecycle.maxBufferedBytes === 0 || this.#closed) return;
    try {
      if ((this.bufferedAmount ?? 0) > lifecycle.maxBufferedBytes) {
        this.close(1013, 'Client too slow');
        lifecycle.onSlowClient();
      }
    } catch {
      // A write backlog check must not interrupt the sender.
    }
  }

  sendJson<T>(payload: T): void {
    this.send(stringifyPayload(payload));
  }

  close(code?: number, reason?: string): void {
    if (this.#closed) {
      lifecycles.get(this)?.onClosing();
      return;
    }
    if (this.#closing) return;
    this.#closing = true;
    try {
      this.#transport.close(code, reason);
      this.#closed = true;
      lifecycles.get(this)?.onClosing();
    } finally {
      this.#closing = false;
    }
  }

  /**
   * Marks the connection closed without touching the transport — used when the
   * peer closed first, so the socket is already gone.
   */
  markClosed(): void {
    this.#closed = true;
  }
}
