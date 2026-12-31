/**
 * Bun WebSocket upgrade — completes a handshake with `server.upgrade()` and
 * routes Bun's serve-time socket handlers back to the framework's sinks.
 *
 * Bun's upgrade is intrinsically out-of-band: `server.upgrade` needs the
 * `Server` instance (reachable only as the fetch callback's second argument)
 * and the socket handlers must be supplied at `Bun.serve()` time. The sink is
 * therefore smuggled through the per-socket `data` bag that Bun attaches to the
 * upgraded socket, and the serve-time handlers read it back off `ws.data`.
 *
 * @module
 * @since 0.2.0
 */

import type { IWebSocketTransport, WebSocketEventSink } from '@setu-ts/common';
import type { WebSocketLike } from '../shared/web-socket-transport.ts';
import {
  closeWebSocket,
  createWebSocketTransport,
  normalizeFrame,
  toTransportError,
} from '../shared/web-socket-transport.ts';
import { BUN_WS_MAX_MESSAGE_BYTES } from '../shared/websocket-ceiling.ts';

/** The largest `maxPayloadLength` Bun takes; it reads `0` as no messages at all. */
const BUN_UNLIMITED_BYTES = 2 ** 32 - 1;
const BUN_DEFAULT_BUFFERED_BYTES = 16 * 1024 * 1024;

/**
 * The per-socket data Bun carries from `server.upgrade()` through to every
 * socket handler.
 *
 * @since 0.2.0
 */
export interface BunSocketData {
  /** The sink this socket's events are routed to. */
  readonly sink: WebSocketEventSink;
}

/**
 * A Bun `ServerWebSocket`, narrowed to what this adapter drives.
 *
 * @since 0.2.0
 */
export interface BunServerWebSocket extends WebSocketLike {
  /** The data bag supplied to `server.upgrade()`. */
  readonly data: BunSocketData;
  /**
   * Sends a frame and returns its write status.
   * @since 0.15.0
   */
  send(data: string | Uint8Array): number | void;
  /**
   * Reads the current number of unsent bytes.
   * @since 0.15.0
   */
  getBufferedAmount?(): number;
  /**
   * Sends a protocol ping.
   * @since 0.15.0
   */
  ping?(): number | void;
}

/**
 * The serve-time socket handler object Bun expects under `Bun.serve`'s
 * `websocket` option.
 *
 * @since 0.2.0
 */
export interface BunWebSocketHandlers {
  /**
   * Bun's per-message ceiling (`maxPayloadLength`), in bytes.
   * @since 0.14.0
   */
  readonly maxPayloadLength?: number;
  /**
   * Bytes Bun may queue before dropping a message. Zero leaves it unlimited.
   * @since 0.15.0
   */
  readonly backpressureLimit?: number;
  /**
   * Called for a protocol pong.
   * @since 0.15.0
   */
  pong?(ws: BunServerWebSocket): void;
  /**
   * Called once the socket is live.
   *
   * @param ws - The upgraded socket
   */
  open(ws: BunServerWebSocket): void;
  /**
   * Called per inbound frame.
   *
   * @param ws - The socket
   * @param message - The frame payload
   */
  message(ws: BunServerWebSocket, message: string | Uint8Array): void;
  /**
   * Called once on close.
   *
   * @param ws - The socket
   * @param code - RFC 6455 close code
   * @param reason - Close reason
   */
  close(ws: BunServerWebSocket, code: number, reason: string): void;
  /**
   * Called on transport error.
   *
   * @param ws - The socket
   * @param error - The error
   */
  error(ws: BunServerWebSocket, error: unknown): void;
}

/**
 * Builds the serve-time handler object that routes every Bun socket event to
 * the sink stored on that socket's `data`.
 *
 * One handler object serves every connection, which is exactly Bun's model —
 * per-connection state lives on `ws.data`, not in the handlers.
 *
 * @param maxMessageBytes - The largest inbound message, `0` for unlimited;
 *   16 MiB when absent
 * @param maxBufferedBytes - The largest write backlog, zero for unlimited
 * @returns The handler object to pass as `Bun.serve`'s `websocket` option
 * @since 0.2.0
 */
export function createBunWebSocketHandlers(
  maxMessageBytes: number = BUN_WS_MAX_MESSAGE_BYTES,
  maxBufferedBytes?: number,
): BunWebSocketHandlers {
  return {
    maxPayloadLength: maxMessageBytes === 0 ? BUN_UNLIMITED_BYTES : maxMessageBytes,
    ...(maxBufferedBytes === undefined ? {} : { backpressureLimit: maxBufferedBytes }),
    open(ws: BunServerWebSocket): void {
      ws.data.sink.onOpen(createBunWebSocketTransport(ws, maxBufferedBytes));
    },
    pong(ws: BunServerWebSocket): void {
      ws.data.sink.onPong?.();
    },
    message(ws: BunServerWebSocket, message: string | Uint8Array): void {
      ws.data.sink.onMessage(normalizeFrame(message));
    },
    close(ws: BunServerWebSocket, code: number, reason: string): void {
      ws.data.sink.onClose({ code, reason });
    },
    error(ws: BunServerWebSocket, error: unknown): void {
      ws.data.sink.onError(toTransportError(error));
    },
  };
}

/** Normalizes Bun's write status and live buffer count. */
function createBunWebSocketTransport(
  ws: BunServerWebSocket,
  maxBufferedBytes: number | undefined,
): IWebSocketTransport {
  const transport = createWebSocketTransport(ws);
  if (ws.getBufferedAmount !== undefined && !('bufferedAmount' in transport)) {
    Object.defineProperty(transport, 'bufferedAmount', { get: () => ws.getBufferedAmount?.() });
  }
  const limit = maxBufferedBytes ?? BUN_DEFAULT_BUFFERED_BYTES;
  const closeIfDropped = (status: number | void, empty: boolean): void => {
    // Zero can also be a successful write of an empty payload.
    if (status !== 0 || (empty && (limit === 0 || (transport.bufferedAmount ?? 0) <= limit)))
      return;
    // The caller can enforce the live byte count before this fallback closes.
    queueMicrotask(() => {
      if (transport.readyState !== 'open') return;
      try {
        closeWebSocket(ws, 1013, 'Client too slow');
      } catch {
        // The socket may have closed since the write.
      }
    });
  };
  transport.send = (data) => {
    closeIfDropped(
      ws.send(data),
      typeof data === 'string' ? data.length === 0 : data.byteLength === 0,
    );
  };
  if (ws.ping !== undefined) transport.ping = () => closeIfDropped(ws.ping?.(), true);
  return transport;
}
