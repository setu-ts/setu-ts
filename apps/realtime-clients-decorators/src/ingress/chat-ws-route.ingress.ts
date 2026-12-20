import type { IWebSocketConnection } from '@setu-ts/common';
import { Gateway, OnMessage } from '@setu-ts/decorator-plugin';
import { CHAT_SOCKET_PATH } from '../contract.ts';

/** Whether `data` is the `{ text }` message `chat.send` reads. */
function isChatMessage(data: unknown): data is { readonly text: string } {
  if (typeof data !== 'object' || data === null) return false;
  return typeof (data as Record<string, unknown>)['text'] === 'string';
}

/**
 * The chat gateway: a WebSocket route whose named `chat.send` event answers
 * each frame carrying an `id` with the handler's value, once
 * `WebSocketPlugin` has registered.
 */
@Gateway(CHAT_SOCKET_PATH)
export class ChatWsRouteIngress {
  /**
   * Acknowledges one `chat.send` frame with the text it carried. The
   * method's resolved value is the frame's acknowledgement; a throw is
   * answered as its error reply.
   *
   * @param _connection - The connection that sent the frame
   * @param data - The frame's event payload
   * @returns The `{ received }` acknowledgement
   */
  @OnMessage('chat.send')
  send(_connection: IWebSocketConnection, data: unknown): { readonly received: string } {
    if (!isChatMessage(data)) {
      // A throwing handler becomes the request's error reply.
      throw new Error('chat.send needs a `{ text }` string.');
    }
    return { received: data.text };
  }
}
