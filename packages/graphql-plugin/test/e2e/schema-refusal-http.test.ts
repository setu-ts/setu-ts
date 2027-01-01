/**
 * Schema refusals and request-error codes over the wire: HTTP with both media
 * types, SSE, and WebSocket, against a real application.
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
  GQL_ERROR,
  GQL_SUBSCRIBE,
} from '../../src/transports/ws/ws-protocol.ts';
import { unusedPort as nodeUnusedPort } from '../../../../test/node-helpers.ts';

const typeDefs = `
  type Query {
    a(n: Int): String
    hello: String
  }
  type Subscription {
    tick(n: Int): String
    strictTick(n: Int!): String
  }
`;

const resolvers = {
  Query: {
    a: () => 'a',
    hello: () => 'world',
  },
  Subscription: {
    tick: {
      subscribe: async function* () {
        yield { tick: 'one' };
      },
      resolve: (payload: { tick: string }) => payload.tick,
    },
    strictTick: {
      subscribe: async function* () {
        yield { strictTick: 'one' };
      },
      resolve: (payload: { strictTick: string }) => payload.strictTick,
    },
  },
};

const decoder = new TextDecoder();

async function drainStream(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  let out = '';
  while (true) {
    const read = await Promise.race([
      reader.read(),
      new Promise<{ done: true; value: undefined }>((resolve) =>
        setTimeout(() => resolve({ done: true, value: undefined }), 5000),
      ),
    ]);
    if (read.done) break;
    out += decoder.decode(read.value, { stream: true });
  }
  try {
    await reader.cancel();
  } catch {
    // already closed
  }
  return out;
}

describe('schema refusal over HTTP', () => {
  it('answers 200 under application/json and 400 under graphql-response+json, with the code on both', async () => {
    const app = createApplication({
      plugins: [RuntimePlugin(), GraphqlPlugin({ typeDefs, resolvers })],
    });
    await app.start({ port: 0 });
    try {
      const body = JSON.stringify({ query: 'query($n:Int){a(n:$n)}', variables: { n: 'abc' } });

      const asJson = await app.inject({
        method: 'POST',
        url: '/graphql',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body,
      });
      expect(asJson.statusCode).toBe(200);
      const jsonBody = asJson.json() as { errors?: Array<{ extensions?: { code?: string } }> };
      expect(jsonBody.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');

      const strict = await app.inject({
        method: 'POST',
        url: '/graphql',
        headers: {
          'content-type': 'application/json',
          accept: 'application/graphql-response+json',
        },
        body,
      });
      expect(strict.statusCode).toBe(400);
      const strictBody = strict.json() as { errors?: Array<{ extensions?: { code?: string } }> };
      expect(strictBody.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
    } finally {
      await app.stop();
    }
  });

  it('answers a syntax error with GRAPHQL_PARSE_FAILED under both media types', async () => {
    const app = createApplication({
      plugins: [RuntimePlugin(), GraphqlPlugin({ typeDefs, resolvers })],
    });
    await app.start({ port: 0 });
    try {
      const body = JSON.stringify({ query: '{ a ' });
      for (const [accept, status] of [
        ['application/json', 200],
        ['application/graphql-response+json', 400],
      ] as const) {
        const res = await app.inject({
          method: 'POST',
          url: '/graphql',
          headers: { 'content-type': 'application/json', accept },
          body,
        });
        expect(res.statusCode).toBe(status);
        const parsed = res.json() as { errors?: Array<{ extensions?: { code?: string } }> };
        expect(parsed.errors?.[0]?.extensions?.code).toBe('GRAPHQL_PARSE_FAILED');
      }
    } finally {
      await app.stop();
    }
  });

  it('answers a validation error with GRAPHQL_VALIDATION_FAILED', async () => {
    const app = createApplication({
      plugins: [RuntimePlugin(), GraphqlPlugin({ typeDefs, resolvers })],
    });
    await app.start({ port: 0 });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/graphql',
        headers: {
          'content-type': 'application/json',
          accept: 'application/graphql-response+json',
        },
        body: JSON.stringify({ query: '{ nope }' }),
      });
      expect(res.statusCode).toBe(400);
      const parsed = res.json() as { errors?: Array<{ extensions?: { code?: string } }> };
      expect(parsed.errors?.[0]?.extensions?.code).toBe('GRAPHQL_VALIDATION_FAILED');
    } finally {
      await app.stop();
    }
  });

  it('gives the code-less batch item errors BAD_REQUEST', async () => {
    const app = createApplication({
      plugins: [RuntimePlugin(), GraphqlPlugin({ typeDefs, resolvers, maxBatchSize: 10 })],
    });
    await app.start({ port: 0 });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/graphql',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(['not-an-object', { variables: {} }]),
      });
      expect(res.statusCode).toBe(200);
      const results = res.json() as Array<{
        errors?: Array<{ message?: string; extensions?: { code?: string } }>;
      }>;
      expect(results[0]?.errors?.[0]).toEqual({
        message: 'Batch item must be a JSON object',
        extensions: { code: 'BAD_REQUEST' },
      });
      expect(results[1]?.errors?.[0]).toEqual({
        message: 'Query parameter is required',
        extensions: { code: 'BAD_REQUEST' },
      });
    } finally {
      await app.stop();
    }
  });
});

describe('schema refusal over SSE', () => {
  it('carries the refusal inside the stream with BAD_USER_INPUT', async () => {
    const app = createApplication({
      plugins: [RuntimePlugin(), GraphqlPlugin({ typeDefs, resolvers, subscriptions: {} })],
    });
    await app.start({ port: 0 });
    try {
      const res = await app.fetch(
        new Request('http://localhost/graphql/stream', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            query: 'subscription($n:Int){tick(n:$n)}',
            variables: { n: 'abc' },
          }),
        }),
      );
      expect(res.status).toBe(200);
      const body = await drainStream(res.body!);
      expect(body).toContain('BAD_USER_INPUT');
      expect(body).toContain('Int cannot represent non-integer value');
      expect(body).toContain('event: complete');
    } finally {
      await app.stop();
    }
  });

  it('carries a null argument refusal inside the stream with BAD_USER_INPUT', async () => {
    const app = createApplication({
      plugins: [RuntimePlugin(), GraphqlPlugin({ typeDefs, resolvers, subscriptions: {} })],
    });
    await app.start({ port: 0 });
    try {
      const res = await app.fetch(
        new Request('http://localhost/graphql/stream', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            query: 'subscription($n: Int = 1) { strictTick(n: $n) }',
            variables: { n: null },
          }),
        }),
      );
      expect(res.status).toBe(200);
      const body = await drainStream(res.body!);
      expect(body).toContain('BAD_USER_INPUT');
      expect(body).toContain('must not be null.');
      expect(body).toContain('"path":["strictTick"]');
      expect(body).toContain('event: complete');
    } finally {
      await app.stop();
    }
  });
});

describe('schema refusal over WebSocket', () => {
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

  it('answers a refused subscribe with an error frame carrying BAD_USER_INPUT', async () => {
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
      await opened(client);
      client.send(encodeFrame({ type: GQL_CONNECTION_INIT }));
      expect(await nextMessage(client)).toContain(GQL_CONNECTION_ACK);

      client.send(
        encodeFrame({
          type: GQL_SUBSCRIBE,
          id: 'one',
          payload: { query: 'subscription($n:Int){tick(n:$n)}', variables: { n: 'abc' } },
        }),
      );
      const error = await nextMessage(client);
      expect(error).toContain(GQL_ERROR);
      expect(error).toContain('"id":"one"');
      expect(error).toContain('BAD_USER_INPUT');
      expect(error).toContain('Int cannot represent non-integer value');
      // An error frame terminates the operation, not the socket.
      expect(client.readyState).toBe(WebSocket.OPEN);
    } finally {
      client.close();
      await app.stop();
    }
  });

  it('answers a null argument refusal with an error frame carrying BAD_USER_INPUT', async () => {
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
      await opened(client);
      client.send(encodeFrame({ type: GQL_CONNECTION_INIT }));
      expect(await nextMessage(client)).toContain(GQL_CONNECTION_ACK);

      client.send(
        encodeFrame({
          type: GQL_SUBSCRIBE,
          id: 'one',
          payload: {
            query: 'subscription($n: Int = 1) { strictTick(n: $n) }',
            variables: { n: null },
          },
        }),
      );
      const error = await nextMessage(client);
      expect(error).toContain(GQL_ERROR);
      expect(error).toContain('"id":"one"');
      expect(error).toContain('BAD_USER_INPUT');
      expect(error).toContain('must not be null.');
      expect(error).toContain('"path":["strictTick"]');
      expect(client.readyState).toBe(WebSocket.OPEN);
    } finally {
      client.close();
      await app.stop();
    }
  });
});
