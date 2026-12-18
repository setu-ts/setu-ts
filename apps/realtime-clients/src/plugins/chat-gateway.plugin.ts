import { CAPABILITIES } from '@setu-ts/common';
import type { IPlugin, IWebSocketService } from '@setu-ts/common';
import { CHAT_SOCKET_PATH } from '../contract.ts';

/** Whether `data` is the `{ text }` message `chat.send` reads. */
function isChatMessage(data: unknown): data is { readonly text: string } {
  if (typeof data !== 'object' || data === null) return false;
  return typeof (data as Record<string, unknown>)['text'] === 'string';
}

/**
 * Registers the chat gateway: a WebSocket route whose named `chat.send` event
 * answers each frame carrying an `id` with the handler's value, once
 * `WebSocketPlugin` has registered.
 */
export function ChatGatewayPlugin(): IPlugin {
  return {
    name: 'chat-gateway',
    version: '0.1.0',
    dependencies: ['websocket-plugin'],
    register(ctx): void {
      ctx.services.get<IWebSocketService>(CAPABILITIES.WEBSOCKET).route(CHAT_SOCKET_PATH, {
        onOpen: () => {},
        events: {
          'chat.send': (_conn, data) => {
            if (!isChatMessage(data)) {
              // A throwing handler becomes the request's error reply.
              throw new Error('chat.send needs a `{ text }` string.');
            }
            return { received: data.text };
          },
        },
      });
    },
  };
}
