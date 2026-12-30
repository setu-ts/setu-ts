/**
 * The WebSocket heartbeat: a ping per interval, and a client that does not
 * answer is released and closed with 1001.
 */

import { describe, expect, it } from 'vitest';
import type {
  GraphqlExecutionResult,
  GraphqlOperationContext,
  GraphqlRequestParams,
  GraphqlSubscriptionOutcome,
  IGraphqlService,
  IWebSocketConnection,
  WebSocketConnectionContext,
} from '@setu-ts/common';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { createWsHandlers } from '../../src/transports/ws/graphql-ws-handler.ts';
import {
  encodeFrame,
  GQL_CONNECTION_INIT,
  GQL_PING,
  GQL_PONG,
  GQL_SUBSCRIBE,
} from '../../src/transports/ws/ws-protocol.ts';

function createMockService(
  outcome: (
    params: GraphqlRequestParams,
    ctx?: GraphqlOperationContext,
  ) => GraphqlSubscriptionOutcome,
): IGraphqlService {
  return {
    execute: () => Promise.resolve({ status: 200, result: { data: {} } }),
    subscribe: (params: GraphqlRequestParams, ctx?: GraphqlOperationContext) =>
      Promise.resolve(outcome(params, ctx)),
    get endpoint() {
      return '/graphql';
    },
    get cachedDocumentCount() {
      return 0;
    },
  };
}

function createMockConnection(): IWebSocketConnection & {
  sent: string[];
  closed?: { code: number; reason?: string };
} {
  const conn = {
    id: 'conn-1',
    data: new Map<string, unknown>(),
    isOpen: true,
    sent: [] as string[],
    closed: undefined as { code: number; reason?: string } | undefined,
    send: (data: string | Uint8Array) => {
      conn.sent.push(typeof data === 'string' ? data : new TextDecoder().decode(data));
    },
    sendJson: <T>(_payload: T) => {},
    close: (code?: number, reason?: string) => {
      (conn as unknown as { isOpen: boolean }).isOpen = false;
      const c: { code: number; reason?: string } = { code: code ?? 1000 };
      if (typeof reason === 'string') c.reason = reason;
      conn.closed = c;
    },
  };
  return conn as IWebSocketConnection & {
    sent: string[];
    closed?: { code: number; reason?: string };
  };
}

const mockContext: WebSocketConnectionContext = {
  url: 'ws://localhost/graphql/ws',
  path: '/graphql/ws',
  query: {},
  headers: new Headers(),
};

async function init(handlers: ReturnType<typeof createWsHandlers>, conn: IWebSocketConnection) {
  handlers.onOpen!(conn, mockContext);
  await handlers.onMessage!(conn, encodeFrame({ type: GQL_CONNECTION_INIT }));
}

describe('the heartbeat idle close', () => {
  it('pings on the first tick and closes a silent client with 1001 on the second', async () => {
    const { fake, runtime } = createFakeRuntime();
    const handlers = createWsHandlers(
      createMockService(() => ({ kind: 'single', status: 200, result: { data: {} } })),
      { heartbeatMs: 1000 },
      runtime,
    );
    const conn = createMockConnection();
    await init(handlers, conn);
    conn.sent.length = 0;

    fake.runTimers();
    expect(conn.sent).toEqual([JSON.stringify({ type: GQL_PING })]);
    expect(conn.closed).toBeUndefined();

    fake.runTimers();
    expect(conn.closed).toEqual({ code: 1001, reason: 'Idle timeout' });
    // The idle close releases the timers: nothing stays armed.
    expect(fake.activeTimerCount).toBe(0);
  });

  it('keeps a client that answers pong', async () => {
    const { fake, runtime } = createFakeRuntime();
    const handlers = createWsHandlers(
      createMockService(() => ({ kind: 'single', status: 200, result: { data: {} } })),
      { heartbeatMs: 1000 },
      runtime,
    );
    const conn = createMockConnection();
    await init(handlers, conn);

    fake.runTimers();
    expect(conn.closed).toBeUndefined();
    await handlers.onMessage!(conn, encodeFrame({ type: GQL_PONG }));
    fake.runTimers();
    expect(conn.closed).toBeUndefined();
    expect(conn.sent.filter((frame) => frame.includes(`"type":"${GQL_PING}"`))).toHaveLength(2);
    handlers.onClose!(conn, { code: 1000 } as CloseEvent);
  });

  it('keeps a client that sends any other message', async () => {
    const { fake, runtime } = createFakeRuntime();
    const handlers = createWsHandlers(
      createMockService(() => ({ kind: 'single', status: 200, result: { data: {} } })),
      { heartbeatMs: 1000 },
      runtime,
    );
    const conn = createMockConnection();
    await init(handlers, conn);

    fake.runTimers();
    await handlers.onMessage!(
      conn,
      encodeFrame({ type: GQL_SUBSCRIBE, id: 'one', payload: { query: '{ hello }' } }),
    );
    fake.runTimers();
    expect(conn.closed).toBeUndefined();
    handlers.onClose!(conn, { code: 1000 } as CloseEvent);
  });

  it('releases live subscriptions when it closes a silent client', async () => {
    let returned = false;
    const stream: AsyncIterable<GraphqlExecutionResult> = {
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise<never>(() => {}),
        return: () => {
          returned = true;
          return Promise.resolve({ done: true, value: undefined });
        },
      }),
    };
    const { fake, runtime } = createFakeRuntime();
    const handlers = createWsHandlers(
      createMockService(() => ({ kind: 'stream', status: 200, stream })),
      { heartbeatMs: 1000 },
      runtime,
    );
    const conn = createMockConnection();
    await init(handlers, conn);
    await handlers.onMessage!(
      conn,
      encodeFrame({ type: GQL_SUBSCRIBE, id: 'one', payload: { query: 'subscription { tick }' } }),
    );
    expect(returned).toBe(false);

    fake.runTimers();
    fake.runTimers();

    expect(conn.closed).toEqual({ code: 1001, reason: 'Idle timeout' });
    expect(returned).toBe(true);
    expect(fake.activeTimerCount).toBe(0);
  });

  it('does not let a throwing conn.close escape the timer', async () => {
    const { fake, runtime } = createFakeRuntime();
    const handlers = createWsHandlers(
      createMockService(() => ({ kind: 'single', status: 200, result: { data: {} } })),
      { heartbeatMs: 1000 },
      runtime,
    );
    const conn = createMockConnection();
    conn.close = () => {
      throw new Error('socket already gone');
    };
    await init(handlers, conn);

    fake.runTimers();
    expect(() => fake.runTimers()).not.toThrow();
    expect(fake.activeTimerCount).toBe(0);
  });

  it('stays off when heartbeatMs is 0', async () => {
    const { fake, runtime } = createFakeRuntime();
    const handlers = createWsHandlers(
      createMockService(() => ({ kind: 'single', status: 200, result: { data: {} } })),
      { heartbeatMs: 0 },
      runtime,
    );
    const conn = createMockConnection();
    await init(handlers, conn);
    // Only the init timeout was armed, and the init already cleared it.
    expect(fake.activeTimerCount).toBe(0);
    fake.runTimers();
    expect(conn.sent).toEqual([JSON.stringify({ type: 'connection_ack' })]);
    expect(conn.closed).toBeUndefined();
  });

  it('runs the shared release exactly once when the idle close precedes onClose', async () => {
    let returnCalls = 0;
    const stream: AsyncIterable<GraphqlExecutionResult> = {
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise<never>(() => {}),
        return: () => {
          returnCalls++;
          return Promise.resolve({ done: true, value: undefined });
        },
      }),
    };
    const { fake, runtime } = createFakeRuntime();
    const handlers = createWsHandlers(
      createMockService(() => ({ kind: 'stream', status: 200, stream })),
      { heartbeatMs: 1000 },
      runtime,
    );
    const conn = createMockConnection();
    await init(handlers, conn);
    await handlers.onMessage!(
      conn,
      encodeFrame({ type: GQL_SUBSCRIBE, id: 'one', payload: { query: 'subscription { tick }' } }),
    );

    fake.runTimers();
    fake.runTimers();
    handlers.onClose!(conn, { code: 1001 } as CloseEvent);

    expect(returnCalls).toBe(1);
    expect(fake.activeTimerCount).toBe(0);
  });
});
