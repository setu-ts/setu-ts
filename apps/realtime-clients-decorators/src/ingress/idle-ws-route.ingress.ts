import type { IWebSocketConnection } from '@setu-ts/common';
import { Gateway, OnOpen } from '@setu-ts/decorator-plugin';
import { IDLE_SOCKET_PATH } from '../contract.ts';

/**
 * The idle socket: a WebSocket route that never sends, so only
 * `WebSocketPlugin`'s heartbeats keep a read-only client past the idle sweep.
 */
@Gateway(IDLE_SOCKET_PATH)
export class IdleWsRouteIngress {
  /**
   * Accepts the open connection; the route sends nothing afterwards.
   *
   * @param _connection - The connection that opened
   */
  @OnOpen
  open(_connection: IWebSocketConnection): void {}
}
