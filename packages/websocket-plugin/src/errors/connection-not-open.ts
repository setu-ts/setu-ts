/**
 * The error a write to a closed connection throws.
 *
 * Internal; not exported from `src/index.ts`.
 *
 * @module
 * @since 0.15.0
 */

import type { IWebSocketConnection } from '@setu-ts/common';

/**
 * Thrown by `send` on a connection that is no longer open. It remembers which
 * connection, so that a client that left can be told from a fault.
 *
 * @since 0.15.0
 */
export class ConnectionNotOpenError extends Error {
  readonly #connection: IWebSocketConnection;

  /**
   * Creates the error.
   *
   * @param connection - The connection that was written to
   */
  constructor(connection: IWebSocketConnection) {
    super(`Cannot send on WebSocket connection ${connection.id}: it is not open`);
    this.#connection = connection;
  }

  /**
   * Whether the refused write was to `connection`.
   *
   * @param connection - The connection to compare
   * @returns `true` for the same connection
   */
  isFor(connection: IWebSocketConnection): boolean {
    return this.#connection === connection;
  }
}
