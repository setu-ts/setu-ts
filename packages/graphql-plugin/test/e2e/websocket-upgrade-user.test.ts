/**
 * The signed-in user over WebSocket: a principal the upgrade authenticated
 * reaches the resolver context as `ctx.user`.
 */

import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { WebSocketPlugin } from '@setu-ts/websocket-plugin';
import type { IPrincipal, MiddlewareFunction } from '@setu-ts/common';
import { GraphqlPlugin } from '../../src/index.ts';
import {
  encodeFrame,
  GQL_CONNECTION_ACK,
  GQL_CONNECTION_INIT,
  GQL_NEXT,
  GQL_SUBSCRIBE,
} from '../../src/transports/ws/ws-protocol.ts';
import { unusedPort as nodeUnusedPort } from '../../../../test/node-helpers.ts';

/** Authentication-band middleware that stamps the given principal. */
function authMiddleware(principal: IPrincipal): MiddlewareFunction {
  return async (ctx, next) => {
    ctx.request.user = principal;
    await next();
  };
}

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
    socket.addEventListener(
      'message',
      (event) => {
        clearTimeout(timer);
        resolve(String(event.data));
      },
      { once: true },
    );
  });
}

describe('the signed-in user over WebSocket', () => {
  it('shows the upgrade principal as ctx.user in a subscription resolver', async () => {
    const principal: IPrincipal = { id: 'u-42', roles: ['admin'] };
    const typeDefs = `
      type Query { hello: String }
      type Subscription { whoami: String }
    `;
    const resolvers = {
      Query: { hello: () => 'world' },
      Subscription: {
        whoami: {
          subscribe: async function* (_source: unknown, _args: unknown, context: unknown) {
            yield { userId: (context as { user?: IPrincipal }).user?.id ?? 'anonymous' };
          },
          resolve: (payload: { userId: string }) => payload.userId,
        },
      },
    };
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        WebSocketPlugin(),
        GraphqlPlugin({ typeDefs, resolvers, subscriptions: {} }),
      ],
    });
    app.middleware.add(authMiddleware(principal), { priority: 300, name: 'auth' });
    const port = await nodeUnusedPort();
    await app.start({ port });
    const client = new WebSocket(`ws://127.0.0.1:${port}/graphql/ws`, ['graphql-transport-ws']);
    try {
      await opened(client);
      client.send(encodeFrame({ type: GQL_CONNECTION_INIT }));
      expect(await nextMessage(client)).toContain(GQL_CONNECTION_ACK);

      client.send(
        encodeFrame({
          type: GQL_SUBSCRIBE,
          id: 'one',
          payload: { query: 'subscription { whoami }' },
        }),
      );
      const next = await nextMessage(client);
      expect(next).toContain(GQL_NEXT);
      expect(next).toContain('"whoami":"u-42"');
    } finally {
      client.close();
      await app.stop();
    }
  });
});
