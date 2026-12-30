/**
 * Subscriptions end during shutdown: a live SSE stream is cut off with its
 * `complete` frame and its source is released before `stop()` resolves; a
 * WebSocket source is released too, and a source that never releases does
 * not hold `stop()` up.
 */

import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { WebSocketPlugin } from '@setu-ts/websocket-plugin';
import { GraphqlPlugin } from '../../src/index.ts';
import {
  encodeFrame,
  GQL_CONNECTION_ACK,
  GQL_CONNECTION_INIT,
  GQL_NEXT,
  GQL_SUBSCRIBE,
} from '../../src/transports/ws/ws-protocol.ts';
import { unusedPort as nodeUnusedPort } from '../../../../test/node-helpers.ts';

const decoder = new TextDecoder();

describe('subscriptions end during shutdown', () => {
  it('cuts an SSE stream off with complete and releases its source before stop() resolves', async () => {
    let released = false;
    const typeDefs = 'type Query { hello: String } type Subscription { tick: String }';
    const resolvers = {
      Query: { hello: () => 'world' },
      Subscription: {
        tick: {
          subscribe: async function* () {
            try {
              for (;;) {
                yield { tick: 'one' };
                await new Promise((resolve) => setTimeout(resolve, 20));
              }
            } finally {
              released = true;
            }
          },
          resolve: (payload: { tick: string }) => payload.tick,
        },
      },
    };
    const app = createApplication({
      plugins: [RuntimePlugin(), GraphqlPlugin({ typeDefs, resolvers, subscriptions: {} })],
    });
    await app.start({ port: 0 });

    const res = await app.fetch(
      new Request('http://localhost/graphql/stream', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'subscription { tick }' }),
      }),
    );
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(decoder.decode(first.value!)).toContain('"tick":"one"');
    expect(released).toBe(false);

    await app.stop();
    expect(released).toBe(true);

    let rest = '';
    while (true) {
      const read = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((resolve) =>
          setTimeout(() => resolve({ done: true, value: undefined }), 5000),
        ),
      ]);
      if (read.done) break;
      rest += decoder.decode(read.value);
      if (rest.includes('event: complete')) break;
    }
    expect(rest).toContain('event: complete');
  });

  it('releases a WebSocket subscription source before stop() resolves', async () => {
    let released = false;
    const typeDefs = 'type Query { hello: String } type Subscription { tick: String }';
    const resolvers = {
      Query: { hello: () => 'world' },
      Subscription: {
        tick: {
          subscribe: async function* () {
            try {
              for (;;) {
                yield { tick: 'one' };
                await new Promise((resolve) => setTimeout(resolve, 20));
              }
            } finally {
              released = true;
            }
          },
          resolve: (payload: { tick: string }) => payload.tick,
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
    const port = await nodeUnusedPort();
    await app.start({ port });
    const client = new WebSocket(`ws://127.0.0.1:${port}/graphql/ws`, ['graphql-transport-ws']);
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timed out waiting for open')), 5000);
        client.onopen = () => {
          clearTimeout(timer);
          resolve();
        };
        client.onerror = () => {
          clearTimeout(timer);
          reject(new Error('socket errored before opening'));
        };
      });
      client.send(encodeFrame({ type: GQL_CONNECTION_INIT }));
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timed out waiting for ack')), 5000);
        client.addEventListener(
          'message',
          (event) => {
            if (String(event.data).includes(GQL_CONNECTION_ACK)) {
              clearTimeout(timer);
              resolve();
            }
          },
          { once: true },
        );
      });
      client.send(
        encodeFrame({
          type: GQL_SUBSCRIBE,
          id: 'one',
          payload: { query: 'subscription { tick }' },
        }),
      );
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timed out waiting for next')), 5000);
        client.addEventListener(
          'message',
          (event) => {
            if (String(event.data).includes(GQL_NEXT)) {
              clearTimeout(timer);
              resolve();
            }
          },
          { once: true },
        );
      });
      expect(released).toBe(false);

      await app.stop();
      expect(released).toBe(true);
    } finally {
      client.close();
    }
  });

  it('still resolves stop() when a source never releases', async () => {
    const typeDefs = 'type Query { hello: String } type Subscription { tick: String }';
    const resolvers = {
      Query: { hello: () => 'world' },
      Subscription: {
        tick: {
          subscribe: () => ({
            [Symbol.asyncIterator]() {
              return {
                next: () => Promise.resolve({ done: false, value: { tick: 'one' } }),
                // A release that never settles.
                return: () => new Promise<never>(() => {}),
              };
            },
          }),
          resolve: (payload: { tick: string }) => payload.tick,
        },
      },
    };
    const app = createApplication({
      plugins: [RuntimePlugin(), GraphqlPlugin({ typeDefs, resolvers, subscriptions: {} })],
    });
    await app.start({ port: 0 });

    const res = await app.fetch(
      new Request('http://localhost/graphql/stream', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'subscription { tick }' }),
      }),
    );
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    await reader.read();

    const started = Date.now();
    await app.stop();
    // Bounded by the 1,000 ms shutdown wait, not held open by the source.
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});
