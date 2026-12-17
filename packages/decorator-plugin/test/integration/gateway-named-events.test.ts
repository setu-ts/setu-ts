/**
 * `@OnMessage` named events over a real socket, for the names a plain record
 * cannot hold.
 *
 * `@OnMessage('__proto__')` and `@OnMessage('constructor')` are ordinary event
 * names — but a registration table keyed by a plain object would have turned
 * `__proto__` into a prototype write and silently registered nothing, so these
 * cases are proven end to end: a real kernel application, a real port, and a
 * real `WebSocket` client that sends the envelope and must get the named
 * method's answer back.
 *
 * @module
 */

import { unusedPort as nodeUnusedPort } from '../../../../test/node-helpers.ts';
import { describe, expect, it } from 'vitest';
import type { IWebSocketConnection } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { WebSocketPlugin } from '@setu-ts/websocket-plugin';
import { Gateway, OnMessage } from '../../src/index.ts';
import { DecoratorPlugin } from '../../src/plugin/decorator-plugin.ts';
import { metadataStore } from '../../src/metadata/metadata-store.ts';

/** Resolves once the socket is open, or rejects on error/timeout. */
function opened(socket: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for open')), 5000);
    socket.onopen = () => {
      clearTimeout(timer);
      resolve();
    };
    socket.onerror = () => {
      clearTimeout(timer);
      reject(new Error('socket errored before opening'));
    };
  });
}

/** Resolves with the next inbound message. */
function nextMessage(socket: WebSocket): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for message')), 5000);
    socket.onmessage = (event: MessageEvent) => {
      clearTimeout(timer);
      resolve(String(event.data));
    };
  });
}

/** Resolves once the socket has closed. */
function closed(socket: WebSocket): Promise<void> {
  return new Promise((resolve) => {
    if (socket.readyState === WebSocket.CLOSED) {
      resolve();
      return;
    }
    socket.onclose = () => resolve();
  });
}

describe('@OnMessage inherited-looking event names (real sockets)', () => {
  it('dispatches __proto__ and constructor events to their declared methods', async () => {
    metadataStore.clear();

    @Gateway('/ws/hostile-names')
    class HostileNames {
      @OnMessage('__proto__')
      proto(connection: IWebSocketConnection): void {
        connection.send('proto-handled');
      }

      @OnMessage('constructor')
      ctor(connection: IWebSocketConnection): void {
        connection.send('ctor-handled');
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), WebSocketPlugin(), DecoratorPlugin({ ingress: [HostileNames] })],
    });
    const port = await nodeUnusedPort();
    await app.start({ port });
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws/hostile-names`);
    try {
      await opened(client);

      const protoReply = nextMessage(client);
      client.send('{"event":"__proto__","data":{"polluted":false}}');
      expect(await protoReply).toBe('proto-handled');

      const ctorReply = nextMessage(client);
      client.send('{"event":"constructor"}');
      expect(await ctorReply).toBe('ctor-handled');
    } finally {
      client.close();
      await closed(client);
      await app.stop();
    }
  });
});
