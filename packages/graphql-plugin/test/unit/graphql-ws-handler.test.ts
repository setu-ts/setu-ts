/**
 * Tests for transports/ws/graphql-ws-handler.ts
 *
 * Covers the graphql-transport-ws state machine: init/ack (incl. duplicate and
 * timeout-eligible init), ping/pong, subscribe registry (duplicate, missing id,
 * before-ack), the three outcome arms (error/single/stream), the ignore rule
 * for unknown ids and unknown message types, the onConnect auth hook, and the
 * heartbeat/protocol-ping scheduler.
 */

import { describe, expect, it, vi } from 'vitest';
import { withHttpStatusHint } from '@setu-ts/common';
import type {
  GraphqlConnectionInfo,
  GraphqlExecutionResult,
  GraphqlOperationContext,
  GraphqlRequestParams,
  GraphqlSubscriptionOutcome,
  IGraphqlService,
  IWebSocketConnection,
  WebSocketConnectionContext,
} from '@setu-ts/common';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { createActiveSources } from '../../src/transports/active-sources.ts';
import { createWsHandlers } from '../../src/transports/ws/graphql-ws-handler.ts';
import {
  decodeFrame,
  encodeFrame,
  GQL_COMPLETE,
  GQL_CONNECTION_ACK,
  GQL_CONNECTION_INIT,
  GQL_ERROR,
  GQL_NEXT,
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

/** Drive init + ack so subsequent subscribe frames are accepted. */
async function init(handlers: ReturnType<typeof createWsHandlers>, conn: IWebSocketConnection) {
  handlers.onOpen!(conn, mockContext);
  await handlers.onMessage!(conn, encodeFrame({ type: GQL_CONNECTION_INIT }));
}

describe('subscription backpressure', () => {
  const limit = 1024 * 1024;

  async function subscribeWithBacklog() {
    const { fake, runtime } = createFakeRuntime();
    const timeout = vi.spyOn(fake, 'setTimeout');
    const sources = createActiveSources(runtime);
    const conn = Object.assign(createMockConnection(), { bufferedAmount: limit + 1 });
    const next = vi
      .fn<AsyncIterator<GraphqlExecutionResult>['next']>()
      .mockResolvedValueOnce({ done: false, value: { data: { update: true } } })
      .mockResolvedValue({ done: true, value: undefined });
    const release = vi.fn(() => Promise.resolve({ done: true, value: undefined } as const));
    const handlers = createWsHandlers(
      createMockService(() => ({
        kind: 'stream',
        status: 200,
        stream: { [Symbol.asyncIterator]: () => ({ next, return: release }) },
      })),
      {},
      runtime,
      null,
      undefined,
      sources,
    );
    await init(handlers, conn);
    await handlers.onMessage!(
      conn,
      encodeFrame({
        type: GQL_SUBSCRIBE,
        id: 'sub',
        payload: { query: 'subscription { update }' },
      }),
    );
    return { fake, timeout, conn, next, release, handlers, sources };
  }

  it('polls without pulling until the socket backlog reaches the limit', async () => {
    const { fake, timeout, conn, next } = await subscribeWithBacklog();
    expect(next).not.toHaveBeenCalled();
    expect(timeout).toHaveBeenLastCalledWith(expect.any(Function), 50);
    fake.runTimers();
    await Promise.resolve();
    expect(next).not.toHaveBeenCalled();
    expect(fake.activeTimerCount).toBe(1);
    const send = conn.send;
    vi.spyOn(conn, 'send').mockImplementation((data) => {
      send(data);
      conn.bufferedAmount = limit + 1;
    });
    conn.bufferedAmount = limit;
    fake.runTimers();
    await vi.waitFor(() => expect(conn.sent).toHaveLength(2));
    expect(next).toHaveBeenCalledTimes(1);
    expect(fake.activeTimerCount).toBe(1);
    conn.bufferedAmount = limit;
    fake.runTimers();
    await vi.waitFor(() =>
      expect(conn.sent.map((frame) => decodeFrame(frame)?.type)).toEqual([
        GQL_CONNECTION_ACK,
        GQL_NEXT,
        GQL_COMPLETE,
      ]),
    );
    expect(next).toHaveBeenCalledTimes(2);
    expect(fake.activeTimerCount).toBe(0);
  });

  it.each(['operation', 'connection', 'shutdown'])(
    'stops polling when the %s ends',
    async (end) => {
      const { fake, conn, next, release, handlers, sources } = await subscribeWithBacklog();
      if (end === 'operation') {
        await handlers.onMessage!(conn, encodeFrame({ type: GQL_COMPLETE, id: 'sub' }));
        expect(release).toHaveBeenCalledTimes(1);
      } else if (end === 'connection') {
        conn.close();
      } else {
        await expect(sources.closeAll(100)).resolves.toBe(0);
      }
      fake.runTimers();
      await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
      expect(next).not.toHaveBeenCalled();
      expect(fake.activeTimerCount).toBe(0);
      expect(conn.sent.map((frame) => decodeFrame(frame)?.type)).toEqual([GQL_CONNECTION_ACK]);
    },
  );
});

describe('createWsHandlers', () => {
  describe('a stream whose source fires after the client completed it', () => {
    /**
     * Behaves like an async generator: `return()` while a `next()` is pending
     * does not settle that `next()` — the source still delivers its value.
     */
    function lateStream(): {
      stream: AsyncIterable<GraphqlExecutionResult>;
      fire: (value: GraphqlExecutionResult) => void;
      fail: (error: unknown) => void;
      returned: () => boolean;
    } {
      let returned = false;
      let deliver: ((r: IteratorResult<GraphqlExecutionResult>) => void) | undefined;
      let reject: ((e: unknown) => void) | undefined;
      const iterator: AsyncIterator<GraphqlExecutionResult> = {
        next: () =>
          new Promise((resolve, rej) => {
            deliver = resolve;
            reject = rej;
          }),
        return: () => {
          returned = true;
          return Promise.resolve({ done: true, value: undefined });
        },
      };
      return {
        stream: { [Symbol.asyncIterator]: () => iterator },
        fire: (value) => deliver?.({ done: false, value }),
        fail: (error) => reject?.(error),
        returned: () => returned,
      };
    }

    function streamingService(
      streams: Array<AsyncIterable<GraphqlExecutionResult>>,
    ): IGraphqlService {
      let call = 0;
      return {
        ...createMockService(() => ({ kind: 'single', status: 200, result: { data: {} } })),
        subscribe: () => {
          const stream = streams[call++] as AsyncIterable<GraphqlExecutionResult>;
          const outcome: GraphqlSubscriptionOutcome = { kind: 'stream', status: 200, stream };
          return Promise.resolve(outcome);
        },
      };
    }

    const subscribeX = encodeFrame({
      type: GQL_SUBSCRIBE,
      id: 'X',
      payload: { query: 'subscription { tick }' },
    });

    it('sends nothing more under the id once the client completed it', async () => {
      const first = lateStream();
      const handlers = createWsHandlers(
        streamingService([first.stream]),
        {},
        createFakeRuntime().runtime,
      );
      const conn = createMockConnection();
      await init(handlers, conn);

      await handlers.onMessage!(conn, subscribeX);
      await handlers.onMessage!(conn, encodeFrame({ type: GQL_COMPLETE, id: 'X' }));
      const before = conn.sent.length;

      first.fire({ data: { tick: 'late' } });
      await new Promise((r) => setTimeout(r, 5));

      expect(conn.sent.slice(before)).toEqual([]);
    });

    it('sends no error frame under the id when the source fails after complete', async () => {
      const first = lateStream();
      const handlers = createWsHandlers(
        streamingService([first.stream]),
        {},
        createFakeRuntime().runtime,
      );
      const conn = createMockConnection();
      await init(handlers, conn);

      await handlers.onMessage!(conn, subscribeX);
      await handlers.onMessage!(conn, encodeFrame({ type: GQL_COMPLETE, id: 'X' }));
      const before = conn.sent.length;

      first.fail(new Error('formatError threw'));
      await new Promise((r) => setTimeout(r, 5));

      expect(conn.sent.slice(before)).toEqual([]);
    });

    it("never sends the first stream's data or completion under a reused id", async () => {
      const first = lateStream();
      const later = lateStream();
      const handlers = createWsHandlers(
        streamingService([first.stream, later.stream]),
        {},
        createFakeRuntime().runtime,
      );
      const conn = createMockConnection();
      await init(handlers, conn);

      await handlers.onMessage!(conn, subscribeX);
      await handlers.onMessage!(conn, encodeFrame({ type: GQL_COMPLETE, id: 'X' }));
      await handlers.onMessage!(conn, subscribeX); // the later operation reuses X
      const before = conn.sent.length;

      first.fire({ data: { tick: 'stale' } });
      await new Promise((r) => setTimeout(r, 5));

      expect(conn.sent.slice(before)).toEqual([]);
      // The later operation is still tracked: the client's `complete` stops it.
      await handlers.onMessage!(conn, encodeFrame({ type: GQL_COMPLETE, id: 'X' }));
      expect(later.returned()).toBe(true);
    });
  });

  describe('a source whose release fails', () => {
    function failingReleaseService(release: () => unknown): IGraphqlService {
      const iterator = {
        next: () => new Promise<IteratorResult<GraphqlExecutionResult>>(() => {}),
        return: release,
      } as AsyncIterator<GraphqlExecutionResult>;
      const outcome: GraphqlSubscriptionOutcome = {
        kind: 'stream',
        status: 200,
        stream: { [Symbol.asyncIterator]: () => iterator },
      };
      return createMockService(() => outcome);
    }

    async function unhandledDuring(action: () => Promise<void> | void): Promise<unknown[]> {
      const seen: unknown[] = [];
      const listener = (reason: unknown): void => {
        seen.push(reason);
      };
      process.on('unhandledRejection', listener);
      try {
        await action();
        await new Promise((r) => setTimeout(r, 10));
      } finally {
        process.off('unhandledRejection', listener);
      }
      return seen;
    }

    it.each([
      ['rejects', (): unknown => Promise.reject(new Error('cursor close failed'))],
      [
        'throws',
        (): unknown => {
          throw new Error('cursor close failed');
        },
      ],
    ] as const)('leaves no unhandled rejection when return() %s', async (_how, release) => {
      for (const end of ['complete', 'close'] as const) {
        const logged: string[] = [];
        const handlers = createWsHandlers(
          failingReleaseService(release),
          {},
          createFakeRuntime().runtime,
          null,
          { error: (msg: string) => logged.push(msg) },
        );
        const conn = createMockConnection();
        await init(handlers, conn);
        await handlers.onMessage!(
          conn,
          encodeFrame({ type: GQL_SUBSCRIBE, id: '1', payload: { query: 'subscription { t }' } }),
        );
        await new Promise((r) => setTimeout(r, 2));

        const unhandled = await unhandledDuring(() =>
          end === 'complete'
            ? handlers.onMessage!(conn, encodeFrame({ type: GQL_COMPLETE, id: '1' }))
            : handlers.onClose!(conn, { code: 1000, reason: '' } as CloseEvent),
        );

        expect(unhandled, end).toEqual([]);
        expect(logged, end).toEqual(['GraphQL WebSocket subscription release failed']);
      }
    });
  });

  it('reports a failed release of a stream completed while it was resolving', async () => {
    const logged: string[] = [];
    let resolveSubscribe: ((o: GraphqlSubscriptionOutcome) => void) | undefined;
    const service: IGraphqlService = {
      ...createMockService(() => ({ kind: 'single', status: 200, result: { data: {} } })),
      subscribe: () =>
        new Promise<GraphqlSubscriptionOutcome>((resolve) => {
          resolveSubscribe = resolve;
        }),
    };
    const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime, null, {
      error: (msg: string) => logged.push(msg),
    });
    const conn = createMockConnection();
    await init(handlers, conn);

    const subscribing = handlers.onMessage!(
      conn,
      encodeFrame({ type: GQL_SUBSCRIBE, id: '1', payload: { query: 'subscription { t }' } }),
    );
    await handlers.onMessage!(conn, encodeFrame({ type: GQL_COMPLETE, id: '1' }));
    const iterator = {
      next: () => new Promise<IteratorResult<GraphqlExecutionResult>>(() => {}),
      return: () => Promise.reject(new Error('cursor close failed')),
    } as AsyncIterator<GraphqlExecutionResult>;
    resolveSubscribe?.({
      kind: 'stream',
      status: 200,
      stream: { [Symbol.asyncIterator]: () => iterator },
    });
    await subscribing;
    await new Promise((r) => setTimeout(r, 2));

    expect(logged).toEqual(['GraphQL WebSocket subscription release failed']);
    expect(conn.sent).toHaveLength(1); // the ack only
  });

  it('does not release a completed stream again when its pending pull then rejects', async () => {
    let releases = 0;
    let rejectPull: ((e: unknown) => void) | undefined;
    const iterator = {
      next: () =>
        new Promise<IteratorResult<GraphqlExecutionResult>>((_resolve, reject) => {
          rejectPull = reject;
        }),
      return: () => {
        releases += 1;
        rejectPull?.(new Error('closed'));
        return Promise.resolve({ done: true as const, value: undefined });
      },
    } as AsyncIterator<GraphqlExecutionResult>;
    const service = createMockService(() => ({
      kind: 'stream',
      status: 200,
      stream: { [Symbol.asyncIterator]: () => iterator },
    }));
    const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime);
    const conn = createMockConnection();
    await init(handlers, conn);

    await handlers.onMessage!(
      conn,
      encodeFrame({ type: GQL_SUBSCRIBE, id: '1', payload: { query: 'subscription { t }' } }),
    );
    await new Promise((r) => setTimeout(r, 2));
    await handlers.onMessage!(conn, encodeFrame({ type: GQL_COMPLETE, id: '1' }));
    await new Promise((r) => setTimeout(r, 5));

    expect(releases).toBe(1);
  });

  it('releases the source when the stream itself rejects', async () => {
    let releases = 0;
    const iterator = {
      next: () => Promise.reject(new Error('iterator misbehaved')),
      return: () => {
        releases += 1;
        return Promise.resolve({ done: true as const, value: undefined });
      },
    } as AsyncIterator<GraphqlExecutionResult>;
    const service = createMockService(() => ({
      kind: 'stream',
      status: 200,
      stream: { [Symbol.asyncIterator]: () => iterator },
    }));
    const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime);
    const conn = createMockConnection();
    await init(handlers, conn);

    await handlers.onMessage!(
      conn,
      encodeFrame({ type: GQL_SUBSCRIBE, id: '1', payload: { query: 'subscription { t }' } }),
    );
    await new Promise((r) => setTimeout(r, 5));

    expect(decodeFrame(conn.sent[1])?.type).toBe(GQL_ERROR);
    expect(releases).toBe(1);
  });

  describe('a late failure never releases a later operation that reused the id', () => {
    /** An iterator whose `next` never settles until `return` is called. */
    function pendingStream(): { stream: AsyncIterable<unknown>; returned: () => boolean } {
      let returned = false;
      let release: (() => void) | undefined;
      const iterator: AsyncIterator<unknown> = {
        next: () =>
          new Promise<IteratorResult<unknown>>((resolve) => {
            release = () => resolve({ done: true, value: undefined });
          }),
        return: () => {
          returned = true;
          release?.();
          return Promise.resolve({ done: true, value: undefined });
        },
      };
      return { stream: { [Symbol.asyncIterator]: () => iterator }, returned: () => returned };
    }

    it.each([
      ['throws', (settle: { reject: (e: unknown) => void }) => settle.reject(new Error('boom'))],
      [
        'returns a request error',
        (settle: { resolve: (o: GraphqlSubscriptionOutcome) => void }) =>
          settle.resolve({ kind: 'error', status: 400, result: { errors: [{ message: 'bad' }] } }),
      ],
    ] as const)(
      'when the first operation %s after the client completed it and reused its id',
      async (_how, finish) => {
        const later = pendingStream();
        let firstSettle!: {
          resolve: (o: GraphqlSubscriptionOutcome) => void;
          reject: (e: unknown) => void;
        };
        let calls = 0;
        const service: IGraphqlService = {
          ...createMockService(() => ({ kind: 'single', status: 200, result: { data: {} } })),
          subscribe: () => {
            calls += 1;
            if (calls === 1) {
              return new Promise<GraphqlSubscriptionOutcome>((resolve, reject) => {
                firstSettle = { resolve, reject };
              });
            }
            const outcome: GraphqlSubscriptionOutcome = {
              kind: 'stream',
              status: 200,
              stream: later.stream as AsyncIterable<GraphqlExecutionResult>,
            };
            return Promise.resolve(outcome);
          },
        };
        const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime);
        const conn = createMockConnection();
        await init(handlers, conn);

        const subscribe = encodeFrame({
          type: GQL_SUBSCRIBE,
          id: 'X',
          payload: { query: 'subscription { tick }' },
        });
        const first = handlers.onMessage!(conn, subscribe);
        await handlers.onMessage!(conn, encodeFrame({ type: GQL_COMPLETE, id: 'X' }));
        await handlers.onMessage!(conn, subscribe); // the later operation, now streaming

        (finish as (s: typeof firstSettle) => void)(firstSettle);
        await first;

        // The later operation is still tracked: the client's `complete` stops it.
        await handlers.onMessage!(conn, encodeFrame({ type: GQL_COMPLETE, id: 'X' }));
        expect(later.returned()).toBe(true);
      },
    );
  });

  describe('a throw from the subscribe phase', () => {
    function throwingService(onSubscribe?: () => void): IGraphqlService {
      return {
        ...createMockService(() => ({ kind: 'single', status: 200, result: { data: {} } })),
        subscribe: () => {
          onSubscribe?.();
          return Promise.reject(new RangeError('Invalid count value: -1'));
        },
      };
    }

    it('logs it, answers the operation with the masked internal error and frees the id', async () => {
      const logged: Array<{ msg: string; err: unknown }> = [];
      const logger = { error: (msg: string, err?: unknown) => logged.push({ msg, err }) };
      const handlers = createWsHandlers(
        throwingService(),
        {},
        createFakeRuntime().runtime,
        null,
        logger,
      );
      const conn = createMockConnection();
      await init(handlers, conn);

      await handlers.onMessage!(
        conn,
        encodeFrame({ type: GQL_SUBSCRIBE, id: '1', payload: { query: '{ t }' } }),
      );

      const frame = decodeFrame(conn.sent[1]);
      expect(frame).toEqual({
        type: GQL_ERROR,
        id: '1',
        payload: [
          { message: 'Internal server error', extensions: { code: 'INTERNAL_SERVER_ERROR' } },
        ],
      });
      expect(JSON.stringify(conn.sent)).not.toContain('Invalid count value');
      expect(logged).toHaveLength(1);
      expect(logged[0]?.msg).toBe('GraphQL WebSocket subscribe failed');

      // The id was released: reusing it is not a duplicate subscriber (4409).
      await handlers.onMessage!(
        conn,
        encodeFrame({ type: GQL_SUBSCRIBE, id: '1', payload: { query: '{ t }' } }),
      );
      expect(conn.closed).toBeUndefined();
      expect(conn.sent).toHaveLength(3);
    });

    it('sends nothing when the connection closed while the operation resolved', async () => {
      const conn = createMockConnection();
      const handlers = createWsHandlers(
        throwingService(() => conn.close(1000)),
        {},
        createFakeRuntime().runtime,
      );
      await init(handlers, conn);

      await handlers.onMessage!(
        conn,
        encodeFrame({ type: GQL_SUBSCRIBE, id: '1', payload: { query: '{ t }' } }),
      );

      expect(conn.sent).toHaveLength(1); // the ack only
    });

    it('keeps a caller error thrown in the subscribe phase as a caller error, unlogged', async () => {
      const logged: unknown[] = [];
      const service: IGraphqlService = {
        ...createMockService(() => ({ kind: 'single', status: 200, result: { data: {} } })),
        subscribe: () =>
          Promise.reject(
            withHttpStatusHint(new Error('token store said: secret'), {
              status: 401,
              title: 'Unauthorized',
              detail: 'Sign in first',
            }),
          ),
      };
      const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime, null, {
        error: (msg: string) => logged.push(msg),
      });
      const conn = createMockConnection();
      await init(handlers, conn);

      await handlers.onMessage!(
        conn,
        encodeFrame({ type: GQL_SUBSCRIBE, id: '1', payload: { query: '{ t }' } }),
      );

      expect(decodeFrame(conn.sent[1])).toEqual({
        type: GQL_ERROR,
        id: '1',
        payload: [{ message: 'Sign in first', extensions: { code: 'UNAUTHENTICATED' } }],
      });
      expect(JSON.stringify(conn.sent)).not.toContain('secret');
      expect(logged).toHaveLength(0);
    });

    it('answers an APQ store failure with the masked internal error and frees the id', async () => {
      const logged: string[] = [];
      const apq = { resolve: () => Promise.reject(new Error('cache store down')) };
      const handlers = createWsHandlers(
        createMockService(() => ({ kind: 'single', status: 200, result: { data: {} } })),
        {},
        createFakeRuntime().runtime,
        apq,
        { error: (msg: string) => logged.push(msg) },
      );
      const conn = createMockConnection();
      await init(handlers, conn);

      await handlers.onMessage!(
        conn,
        encodeFrame({ type: GQL_SUBSCRIBE, id: '1', payload: { query: '{ t }' } }),
      );

      expect(decodeFrame(conn.sent[1])?.payload).toEqual([
        { message: 'Internal server error', extensions: { code: 'INTERNAL_SERVER_ERROR' } },
      ]);
      expect(logged).toEqual(['GraphQL WebSocket subscribe failed']);
    });

    it('reports to runtime.reportError, userinfo masked, when no logger is registered', async () => {
      const records: Array<Readonly<Record<string, unknown>>> = [];
      const { runtime } = createFakeRuntime();
      Object.assign(runtime, {
        reportError: (record: Readonly<Record<string, unknown>>) => records.push(record),
      });
      const service: IGraphqlService = {
        ...createMockService(() => ({ kind: 'single', status: 200, result: { data: {} } })),
        subscribe: () => Promise.reject(new Error('cannot reach redis://user:pw@cache:6379')),
      };
      const handlers = createWsHandlers(service, {}, runtime);
      const conn = createMockConnection();
      await init(handlers, conn);

      await handlers.onMessage!(
        conn,
        encodeFrame({ type: GQL_SUBSCRIBE, id: '1', payload: { query: '{ t }' } }),
      );

      expect(records).toHaveLength(1);
      expect(records[0]?.msg).toBe('GraphQL WebSocket subscribe failed');
      expect(records[0]?.level).toBe('error');
      expect(JSON.stringify(records[0])).not.toContain('user:pw');
    });

    it('answers a revoked Proxy thrown in the subscribe phase with the masked error', async () => {
      const { proxy, revoke } = Proxy.revocable({}, {});
      revoke();
      const service: IGraphqlService = {
        ...createMockService(() => ({ kind: 'single', status: 200, result: { data: {} } })),
        subscribe: () => Promise.reject(proxy),
      };
      const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime, null, {
        error: () => {},
      });
      const conn = createMockConnection();
      await init(handlers, conn);

      await handlers.onMessage!(
        conn,
        encodeFrame({ type: GQL_SUBSCRIBE, id: '1', payload: { query: '{ t }' } }),
      );

      expect(decodeFrame(conn.sent[1])?.payload).toEqual([
        { message: 'Internal server error', extensions: { code: 'INTERNAL_SERVER_ERROR' } },
      ]);
    });

    it('does not report a failed APQ refusal send as a subscribe failure', async () => {
      const logged: string[] = [];
      const apq = {
        resolve: () => ({
          ok: false as const,
          message: 'PersistedQueryNotFound',
          code: 'PERSISTED_QUERY_NOT_FOUND',
          status: 200,
        }),
      };
      const handlers = createWsHandlers(
        createMockService(() => ({ kind: 'single', status: 200, result: { data: {} } })),
        {},
        createFakeRuntime().runtime,
        apq,
        { error: (msg: string) => logged.push(msg) },
      );
      const conn = createMockConnection();
      await init(handlers, conn);
      let sends = 0;
      conn.send = () => {
        sends += 1;
        throw new Error('socket went away');
      };

      await expect(
        handlers.onMessage!(
          conn,
          encodeFrame({ type: GQL_SUBSCRIBE, id: '1', payload: { query: '{ t }' } }),
        ),
      ).rejects.toThrow('socket went away');
      expect(sends).toBe(1);
      expect(logged).toEqual([]);
    });

    it('still answers the client when the logger itself throws', async () => {
      const handlers = createWsHandlers(throwingService(), {}, createFakeRuntime().runtime, null, {
        error: () => {
          throw new Error('logger down');
        },
      });
      const conn = createMockConnection();
      await init(handlers, conn);

      await handlers.onMessage!(
        conn,
        encodeFrame({ type: GQL_SUBSCRIBE, id: '1', payload: { query: '{ t }' } }),
      );

      expect(decodeFrame(conn.sent[1])?.type).toBe(GQL_ERROR);
    });
  });

  it('returns handlers object', () => {
    const service = createMockService(() => ({
      kind: 'single',
      status: 200,
      result: { data: {} },
    }));
    const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime);
    expect(typeof handlers.onOpen).toBe('function');
    expect(typeof handlers.onMessage).toBe('function');
    expect(typeof handlers.onClose).toBe('function');
    expect(typeof handlers.onError).toBe('function');
  });

  it('onOpen initializes state and starts init timer', () => {
    const service = createMockService(() => ({
      kind: 'single',
      status: 200,
      result: { data: {} },
    }));
    const handlers = createWsHandlers(
      service,
      { connectionInitWaitMs: 5000 },
      createFakeRuntime().runtime,
    );
    const conn = createMockConnection();

    handlers.onOpen!(conn, mockContext);

    const state = conn.data.get('__wsState') as
      | {
          initialized: boolean;
          acknowledged: boolean;
          connectionInfo: GraphqlConnectionInfo;
        }
      | undefined;
    expect(state).toBeDefined();
    expect(state!.initialized).toBe(false);
    expect(state!.acknowledged).toBe(false);
    expect(state!.connectionInfo.id).toBe('conn-1');
    // Tear down the init timer to satisfy the op sanitizer.
    handlers.onClose!(conn, { code: 1000, reason: '' } as CloseEvent);
  });

  it('connection_init sends connection_ack', async () => {
    const service = createMockService(() => ({
      kind: 'single',
      status: 200,
      result: { data: {} },
    }));
    const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime);
    const conn = createMockConnection();

    await init(handlers, conn);

    expect(conn.sent.length).toBe(1);
    const ack = decodeFrame(conn.sent[0]);
    expect(ack!.type).toBe(GQL_CONNECTION_ACK);
  });

  it('connection_init records connection params on the connection info', async () => {
    let seenCtx: GraphqlOperationContext | undefined;
    const service = createMockService((_params, ctx) => {
      seenCtx = ctx;
      return { kind: 'single', status: 200, result: { data: {} } };
    });
    const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime);
    const conn = createMockConnection();

    handlers.onOpen!(conn, mockContext);
    await handlers.onMessage!(
      conn,
      encodeFrame({ type: GQL_CONNECTION_INIT, payload: { token: 'abc' } }),
    );
    await handlers.onMessage!(
      conn,
      encodeFrame({ type: GQL_SUBSCRIBE, id: '1', payload: { query: '{ t }' } }),
    );

    // The subscribe path reads connectionParams off the connection info.
    expect(seenCtx?.connection?.connectionParams).toEqual({ token: 'abc' });
  });

  it('duplicate connection_init closes with 4429', async () => {
    const service = createMockService(() => ({
      kind: 'single',
      status: 200,
      result: { data: {} },
    }));
    const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime);
    const conn = createMockConnection();

    await init(handlers, conn);
    await handlers.onMessage!(conn, encodeFrame({ type: GQL_CONNECTION_INIT }));

    expect(conn.closed).toBeDefined();
    expect(conn.closed!.code).toBe(4429);
  });

  it('subscribe before ack closes with 4401', async () => {
    const service = createMockService(() => ({
      kind: 'single',
      status: 200,
      result: { data: {} },
    }));
    const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime);
    const conn = createMockConnection();

    handlers.onOpen!(conn, mockContext);
    await handlers.onMessage!(
      conn,
      encodeFrame({ type: GQL_SUBSCRIBE, id: '1', payload: { query: '{ hello }' } }),
    );

    expect(conn.closed).toBeDefined();
    expect(conn.closed!.code).toBe(4401);
  });

  it('ping sends pong', async () => {
    const service = createMockService(() => ({
      kind: 'single',
      status: 200,
      result: { data: {} },
    }));
    const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime);
    const conn = createMockConnection();

    await init(handlers, conn);
    await handlers.onMessage!(conn, encodeFrame({ type: GQL_PING }));

    const pong = decodeFrame(conn.sent[1]);
    expect(pong!.type).toBe(GQL_PONG);
  });

  it('ping when connection is closed sends nothing', async () => {
    const service = createMockService(() => ({
      kind: 'single',
      status: 200,
      result: { data: {} },
    }));
    const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime);
    const conn = createMockConnection();

    await init(handlers, conn);
    // Close the connection so conn.isOpen is false.
    (conn as unknown as { isOpen: boolean }).isOpen = false;
    await handlers.onMessage!(conn, encodeFrame({ type: GQL_PING }));

    // Only the ack was sent before the close; no pong.
    expect(conn.sent.length).toBe(1);
  });

  it('ping when connection is closed does not throw', async () => {
    const service = createMockService(() => ({
      kind: 'single',
      status: 200,
      result: { data: {} },
    }));
    const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime);
    const conn = createMockConnection();

    await init(handlers, conn);
    // Close the connection so conn.isOpen is false.
    (conn as unknown as { isOpen: boolean }).isOpen = false;
    // This should not throw even though the connection is closed.
    await expect(
      handlers.onMessage!(conn, encodeFrame({ type: GQL_PING })),
    ).resolves.toBeUndefined();
  });

  it('pong is accepted as a no-op', async () => {
    const service = createMockService(() => ({
      kind: 'single',
      status: 200,
      result: { data: {} },
    }));
    const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime);
    const conn = createMockConnection();

    await init(handlers, conn);
    await handlers.onMessage!(conn, encodeFrame({ type: GQL_PONG }));

    // No additional frame, no close.
    expect(conn.sent.length).toBe(1);
    expect(conn.closed).toBeUndefined();
  });

  it('subscribe missing id closes with 4400', async () => {
    const service = createMockService(() => ({
      kind: 'single',
      status: 200,
      result: { data: {} },
    }));
    const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime);
    const conn = createMockConnection();

    await init(handlers, conn);
    await handlers.onMessage!(
      conn,
      encodeFrame({ type: GQL_SUBSCRIBE, payload: { query: '{ x }' } }),
    );

    expect(conn.closed).toBeDefined();
    expect(conn.closed!.code).toBe(4400);
  });

  it('subscribe threads operationName, variables, and extensions to the service', async () => {
    let received: GraphqlRequestParams | undefined;
    const service = createMockService((params) => {
      received = params;
      return { kind: 'single', status: 200, result: { data: {} } };
    });
    const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime);
    const conn = createMockConnection();

    await init(handlers, conn);
    await handlers.onMessage!(
      conn,
      encodeFrame({
        type: GQL_SUBSCRIBE,
        id: '1',
        payload: {
          query: '{ hello }',
          operationName: 'Hello',
          variables: { id: '1' },
          extensions: { persistedQuery: { version: 1 } },
        },
      }),
    );

    expect(received).toBeDefined();
    expect(received!.operationName).toBe('Hello');
    expect(received!.variables).toEqual({ id: '1' });
    expect(received!.extensions).toEqual({ persistedQuery: { version: 1 } });
  });

  it('subscribe emits next and complete for single result', async () => {
    const service = createMockService(() => ({
      kind: 'single',
      status: 200,
      result: { data: { hello: 'world' } },
    }));
    const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime);
    const conn = createMockConnection();

    await init(handlers, conn);
    await handlers.onMessage!(
      conn,
      encodeFrame({ type: GQL_SUBSCRIBE, id: '1', payload: { query: '{ hello }' } }),
    );

    // ack, next, complete
    expect(conn.sent.length).toBe(3);
    const next = decodeFrame(conn.sent[1]);
    expect(next!.type).toBe(GQL_NEXT);
    expect(next!.id).toBe('1');
    const complete = decodeFrame(conn.sent[2]);
    expect(complete!.type).toBe(GQL_COMPLETE);
    expect(complete!.id).toBe('1');
  });

  it('subscribe emits error (no complete) for request error', async () => {
    const service = createMockService(() => ({
      kind: 'error',
      status: 400,
      result: { errors: [{ message: 'Validation error' }] },
    }));
    const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime);
    const conn = createMockConnection();

    await init(handlers, conn);
    await handlers.onMessage!(
      conn,
      encodeFrame({ type: GQL_SUBSCRIBE, id: '1', payload: { query: '{ invalid }' } }),
    );

    // ack + error (no complete)
    expect(conn.sent.length).toBe(2);
    const error = decodeFrame(conn.sent[1]);
    expect(error!.type).toBe(GQL_ERROR);
    expect(error!.id).toBe('1');
  });

  it('client complete releases an active subscription', async () => {
    const releaseStream: (() => void)[] = [];
    const service = createMockService(() => ({
      kind: 'stream',
      status: 200,
      stream: (async function* () {
        yield { data: { tick: 0 } };
        await new Promise<void>((resolve) => {
          releaseStream.push(resolve);
        });
      })(),
    }));
    const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime);
    const conn = createMockConnection();

    await init(handlers, conn);
    await handlers.onMessage!(
      conn,
      encodeFrame({ type: GQL_SUBSCRIBE, id: '1', payload: { query: 'subscription { tick }' } }),
    );
    // The pump is fire-and-forget; let its first iteration run before asserting.
    await new Promise((r) => setTimeout(r, 5));
    expect(decodeFrame(conn.sent[1])!.type).toBe(GQL_NEXT);

    await handlers.onMessage!(conn, encodeFrame({ type: GQL_COMPLETE, id: '1' }));

    // Resolve the stream — the suppressed subscription must emit no further
    // `next` (data) frames. (A trailing protocol `complete` when the generator
    // ends is benign and not asserted against here.)
    if (releaseStream[0]) releaseStream[0]();
    await new Promise((r) => setTimeout(r, 10));
    const nextCount = conn.sent
      .map((s) => decodeFrame(s)?.type)
      .filter((t) => t === GQL_NEXT).length;
    expect(nextCount).toBe(1); // only tick:0
  });

  it('client complete for an unknown id is ignored', async () => {
    const service = createMockService(() => ({
      kind: 'single',
      status: 200,
      result: { data: {} },
    }));
    const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime);
    const conn = createMockConnection();

    await init(handlers, conn);
    await handlers.onMessage!(conn, encodeFrame({ type: GQL_COMPLETE, id: 'nope' }));

    expect(conn.isOpen).toBe(true);
    expect(conn.closed).toBeUndefined();
  });

  it('client complete without an id is ignored', async () => {
    const service = createMockService(() => ({
      kind: 'single',
      status: 200,
      result: { data: {} },
    }));
    const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime);
    const conn = createMockConnection();

    await init(handlers, conn);
    await handlers.onMessage!(conn, encodeFrame({ type: GQL_COMPLETE }));

    expect(conn.isOpen).toBe(true);
  });

  it('a stream that completes normally emits complete', async () => {
    const service = createMockService(() => ({
      kind: 'stream',
      status: 200,
      stream: (async function* () {
        yield { data: { tick: 0 } };
      })(),
    }));
    const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime);
    const conn = createMockConnection();

    await init(handlers, conn);
    await handlers.onMessage!(
      conn,
      encodeFrame({ type: GQL_SUBSCRIBE, id: '1', payload: { query: 'subscription { tick }' } }),
    );
    // Allow the pump to drain the generator to completion.
    await new Promise((r) => setTimeout(r, 10));

    // ack, next, complete (from pump's done branch)
    expect(conn.sent.length).toBe(3);
    expect(decodeFrame(conn.sent[2])!.type).toBe(GQL_COMPLETE);
  });

  it('a stream that throws emits error and no complete', async () => {
    const service = createMockService(() => ({
      kind: 'stream',
      status: 200,
      stream: (async function* () {
        yield { data: { tick: 0 } };
        throw new Error('producer failed');
      })(),
    }));
    const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime);
    const conn = createMockConnection();

    await init(handlers, conn);
    await handlers.onMessage!(
      conn,
      encodeFrame({ type: GQL_SUBSCRIBE, id: '1', payload: { query: 'subscription { tick }' } }),
    );
    await new Promise((r) => setTimeout(r, 10));

    const errorFrame = decodeFrame(conn.sent[2]);
    expect(errorFrame!.type).toBe(GQL_ERROR);
    // The pump must NOT put a raw producer message on the wire. Masking is the
    // service's job (it converts a source failure into a masked payload), and
    // this last-resort frame is generic so a fake or misbehaving iterator
    // cannot publish internals the HTTP path masks.
    const payload = JSON.stringify(errorFrame!.payload);
    expect(payload).not.toContain('producer failed');
    expect(payload).toContain('Internal server error');
  });

  it('a closed connection suppresses pump output without throwing', async () => {
    const service = createMockService(() => ({
      kind: 'stream',
      status: 200,
      stream: (async function* () {
        yield { data: { tick: 0 } };
      })(),
    }));
    const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime);
    const conn = createMockConnection();

    await init(handlers, conn);
    // Close the connection so conn.isOpen is false when the pump tries to send.
    (conn as unknown as { isOpen: boolean }).isOpen = false;
    await handlers.onMessage!(
      conn,
      encodeFrame({ type: GQL_SUBSCRIBE, id: '1', payload: { query: 'subscription { tick }' } }),
    );
    await new Promise((r) => setTimeout(r, 10));

    // Only the ack was sent (before the close); the pump emitted nothing.
    expect(conn.sent.length).toBe(1);
  });

  it('onConnect returning false closes with 4403', async () => {
    const service = createMockService(() => ({
      kind: 'single',
      status: 200,
      result: { data: {} },
    }));
    const handlers = createWsHandlers(
      service,
      { onConnect: () => false },
      createFakeRuntime().runtime,
    );
    const conn = createMockConnection();

    handlers.onOpen!(conn, mockContext);
    await handlers.onMessage!(
      conn,
      encodeFrame({ type: GQL_CONNECTION_INIT, payload: { token: 'bad' } }),
    );

    expect(conn.closed).toBeDefined();
    expect(conn.closed!.code).toBe(4403);
  });

  it('onConnect throwing closes with 4403 and Forbidden', async () => {
    const service = createMockService(() => ({
      kind: 'single',
      status: 200,
      result: { data: {} },
    }));
    const handlers = createWsHandlers(
      service,
      {
        onConnect: () => {
          throw new Error('auth service down');
        },
      },
      createFakeRuntime().runtime,
    );
    const conn = createMockConnection();

    handlers.onOpen!(conn, mockContext);
    await handlers.onMessage!(conn, encodeFrame({ type: GQL_CONNECTION_INIT }));

    expect(conn.closed).toBeDefined();
    expect(conn.closed!.code).toBe(4403);
    expect(conn.closed!.reason).toBe('Forbidden');
  });

  it('onConnect with no answer accepts the connection', async () => {
    const service = createMockService(() => ({
      kind: 'single',
      status: 200,
      result: { data: {} },
    }));
    const handlers = createWsHandlers(
      service,
      { onConnect: () => undefined },
      createFakeRuntime().runtime,
    );
    const conn = createMockConnection();

    handlers.onOpen!(conn, mockContext);
    await handlers.onMessage!(conn, encodeFrame({ type: GQL_CONNECTION_INIT }));

    expect(conn.closed).toBeUndefined();
    expect(decodeFrame(conn.sent[0])!.type).toBe(GQL_CONNECTION_ACK);
  });

  it('unknown message type closes with 4400', async () => {
    const service = createMockService(() => ({
      kind: 'single',
      status: 200,
      result: { data: {} },
    }));
    const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime);
    const conn = createMockConnection();

    await init(handlers, conn);
    await handlers.onMessage!(conn, JSON.stringify({ type: 'unknown_type' }));

    // PROTOCOL.md: an unrecognised message TYPE is an immediate 4400. The
    // ignore rule covers unknown IDs, which the next test pins.
    expect(conn.closed?.code).toBe(4400);
  });

  it('a server-to-client type arriving inbound closes with 4400', async () => {
    const service = createMockService(() => ({
      kind: 'single',
      status: 200,
      result: { data: {} },
    }));
    const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime);
    const conn = createMockConnection();

    await init(handlers, conn);
    await handlers.onMessage!(conn, encodeFrame({ type: GQL_NEXT, id: '1' }));

    expect(conn.closed?.code).toBe(4400);
  });

  it('a `complete` for an unknown id is ignored, never fatal', async () => {
    const service = createMockService(() => ({
      kind: 'single',
      status: 200,
      result: { data: {} },
    }));
    const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime);
    const conn = createMockConnection();

    await init(handlers, conn);
    await handlers.onMessage!(conn, encodeFrame({ type: GQL_COMPLETE, id: 'never-existed' }));

    expect(conn.isOpen).toBe(true);
    expect(conn.closed).toBeUndefined();
  });

  it('duplicate subscribe id closes with 4409', async () => {
    const service = createMockService(() => ({
      kind: 'stream',
      status: 200,
      stream: (async function* () {
        yield { data: {} };
      })(),
    }));
    const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime);
    const conn = createMockConnection();

    await init(handlers, conn);
    await handlers.onMessage!(
      conn,
      encodeFrame({ type: GQL_SUBSCRIBE, id: '1', payload: { query: 'subscription { tick }' } }),
    );
    await handlers.onMessage!(
      conn,
      encodeFrame({ type: GQL_SUBSCRIBE, id: '1', payload: { query: 'subscription { tick }' } }),
    );

    expect(conn.closed).toBeDefined();
    expect(conn.closed!.code).toBe(4409);
  });

  it('invalid frame closes with 4400', async () => {
    const service = createMockService(() => ({
      kind: 'single',
      status: 200,
      result: { data: {} },
    }));
    const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime);
    const conn = createMockConnection();

    handlers.onOpen!(conn, mockContext);
    await handlers.onMessage!(conn, 'not json at all');

    expect(conn.closed).toBeDefined();
    expect(conn.closed!.code).toBe(4400);
  });

  it('a message on a connection with no state is ignored', async () => {
    const service = createMockService(() => ({
      kind: 'single',
      status: 200,
      result: { data: {} },
    }));
    const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime);
    const conn = createMockConnection();
    // Note: onOpen NOT called → no __wsState on conn.data.

    await handlers.onMessage!(conn, encodeFrame({ type: GQL_CONNECTION_INIT }));

    expect(conn.sent.length).toBe(0);
    expect(conn.closed).toBeUndefined();
  });

  it('heartbeatMs > 0 schedules protocol ping frames', async () => {
    const service = createMockService(() => ({
      kind: 'single',
      status: 200,
      result: { data: {} },
    }));
    const { fake, runtime } = createFakeRuntime();
    const handlers = createWsHandlers(service, { heartbeatMs: 5 }, runtime);
    const conn = createMockConnection();

    // init() clears the connection-init timeout, leaving only the heartbeat
    // armed — otherwise the init timer fires first and closes the socket.
    await init(handlers, conn);
    conn.sent.length = 0;
    // Driven, not waited on: the transport takes its timers from runtime
    // services precisely so a tick is deterministic here.
    fake.runTimers();

    const pings = conn.sent.map((s) => decodeFrame(s)).filter((f) => f?.type === GQL_PING);
    expect(pings.length).toBe(1);

    // onClose must release BOTH timers, or a closed socket keeps scheduling.
    handlers.onClose!(conn, { code: 1000, reason: '' } as CloseEvent);
    expect(fake.activeTimerCount).toBe(0);
  });

  it('onError is a no-op', () => {
    const service = createMockService(() => ({
      kind: 'single',
      status: 200,
      result: { data: {} },
    }));
    const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime);
    const conn = createMockConnection();

    handlers.onOpen!(conn, mockContext);
    // onError should not throw and should not change connection state.
    handlers.onError!(conn, new Error('test error'));
    expect(conn.isOpen).toBe(true);
    expect(conn.closed).toBeUndefined();
  });

  it('onClose clears the init and heartbeat timers', () => {
    const service = createMockService(() => ({
      kind: 'single',
      status: 200,
      result: { data: {} },
    }));
    const handlers = createWsHandlers(service, { heartbeatMs: 5 }, createFakeRuntime().runtime);
    const conn = createMockConnection();

    handlers.onOpen!(conn, mockContext);
    const state = conn.data.get('__wsState') as { initTimer: unknown; heartbeatTimer: unknown };
    expect(state.heartbeatTimer).not.toBeNull();

    handlers.onClose!(conn, { code: 1000, reason: '' } as CloseEvent);
    expect(state.heartbeatTimer).toBeNull();
    expect(state.initTimer).toBeNull();
  });

  // C1 regression: onClose must release every active subscription iterator.
  it('C1: onClose releases active subscription iterators', async () => {
    const returnCalls: string[] = [];
    const service = createMockService(() => ({
      kind: 'stream',
      status: 200,
      stream: (async function* () {
        yield { data: { tick: 0 } };
        await new Promise<void>((resolve) => setTimeout(resolve, 100));
        yield { data: { tick: 1 } };
      })(),
    }));
    const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime);
    const conn = createMockConnection();

    handlers.onOpen!(conn, mockContext);
    await handlers.onMessage!(conn, encodeFrame({ type: GQL_CONNECTION_INIT }));
    await handlers.onMessage!(
      conn,
      encodeFrame({ type: GQL_SUBSCRIBE, id: '1', payload: { query: 'subscription { tick }' } }),
    );
    await new Promise((r) => setTimeout(r, 10));

    // Intercept the iterator's return to track calls.
    const state = conn.data.get('__wsState') as {
      subscriptions: Map<string, { iterator: AsyncIterator<unknown>; suppressed: boolean }>;
    };
    const sub = state.subscriptions.get('1');
    expect(sub).toBeDefined();
    const origReturn = sub!.iterator.return;
    sub!.iterator.return = () => {
      returnCalls.push('1');
      return origReturn!.call(sub!.iterator);
    };

    // Close the connection — this must release the iterator.
    handlers.onClose!(conn, { code: 1000, reason: '' } as CloseEvent);

    // The iterator's return() must have been called.
    expect(returnCalls).toContain('1');
    // The subscriptions map must be empty after close.
    expect(state.subscriptions.size).toBe(0);
  });

  // C6: WS APQ path — hash-only subscribe returns PERSISTED_QUERY_NOT_FOUND.
  it('WS APQ: hash-only subscribe with missing hash returns GQL_ERROR with PERSISTED_QUERY_NOT_FOUND', async () => {
    const service = createMockService(() => ({
      kind: 'single',
      status: 200,
      result: { data: {} },
    }));
    // First resolve call: hash not found.
    let resolveCallCount = 0;
    const apqResolver = {
      resolve: (p: { query?: string; extensions?: Record<string, unknown> }) => {
        resolveCallCount++;
        if (resolveCallCount === 1) {
          return {
            ok: false as const,
            message: 'PersistedQueryNotFound',
            code: 'PERSISTED_QUERY_NOT_FOUND',
            status: 400,
          };
        }
        return { ok: true as const, query: p.query ?? '' };
      },
    };
    const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime, apqResolver);
    const conn = createMockConnection();

    await init(handlers, conn);
    // Hash-only subscribe (no query, only persistedQuery extension).
    await handlers.onMessage!(
      conn,
      encodeFrame({
        type: GQL_SUBSCRIBE,
        id: '1',
        payload: {
          extensions: { persistedQuery: { version: 1, sha256Hash: 'abc123' } },
        },
      }),
    );

    // ack + error frame (no service call because APQ rejected).
    expect(conn.sent.length).toBe(2);
    const errorFrame = decodeFrame(conn.sent[1]);
    expect(errorFrame!.type).toBe(GQL_ERROR);
    expect(errorFrame!.id).toBe('1');
    const payload = errorFrame!.payload as unknown as Array<{
      message: string;
      extensions?: { code: string };
    }>;
    expect(payload[0].message).toBe('PersistedQueryNotFound');
    expect(payload[0].extensions?.code).toBe('PERSISTED_QUERY_NOT_FOUND');
    expect(resolveCallCount).toBe(1);
  });

  // C6: WS APQ path — retry with query+hash succeeds and query is passed through.
  it('WS APQ: retry with query+hash persists and passes query to service', async () => {
    let receivedParams:
      | {
          query?: string;
          operationName?: string;
          variables?: Record<string, unknown>;
          extensions?: Record<string, unknown>;
        }
      | undefined;
    const service = createMockService((params) => {
      receivedParams = params;
      return { kind: 'single', status: 200, result: { data: { hello: 'world' } } };
    });
    // First resolve: hash not found. Second resolve: query+hash -> ok, persists.
    let resolveCallCount = 0;
    const apqResolver = {
      resolve: (p: { query?: string; extensions?: Record<string, unknown> }) => {
        resolveCallCount++;
        if (resolveCallCount === 1) {
          return {
            ok: false as const,
            message: 'PersistedQueryNotFound',
            code: 'PERSISTED_QUERY_NOT_FOUND',
            status: 400,
          };
        }
        // Second call: query + hash present — accept and persist.
        return { ok: true as const, query: p.query ?? '' };
      },
    };
    const handlers = createWsHandlers(service, {}, createFakeRuntime().runtime, apqResolver);
    const conn = createMockConnection();

    await init(handlers, conn);
    // First attempt: hash-only, should get error.
    await handlers.onMessage!(
      conn,
      encodeFrame({
        type: GQL_SUBSCRIBE,
        id: '1',
        payload: {
          extensions: { persistedQuery: { version: 1, sha256Hash: 'abc123' } },
        },
      }),
    );
    expect(decodeFrame(conn.sent[1])!.type).toBe(GQL_ERROR);
    expect(resolveCallCount).toBe(1);

    // Second attempt: query + hash — should succeed.
    await handlers.onMessage!(
      conn,
      encodeFrame({
        type: GQL_SUBSCRIBE,
        id: '2',
        payload: {
          query: '{ hello }',
          extensions: { persistedQuery: { version: 1, sha256Hash: 'abc123' } },
        },
      }),
    );
    // ack + error (id:1) + next (id:2) + complete (id:2)
    expect(conn.sent.length).toBe(4);
    expect(decodeFrame(conn.sent[2])!.type).toBe(GQL_NEXT);
    expect(decodeFrame(conn.sent[3])!.type).toBe(GQL_COMPLETE);
    expect(receivedParams?.query).toBe('{ hello }');
    expect(resolveCallCount).toBe(2);
  });
});

it('enforces the init deadline and contains late or failed heartbeat writes', async () => {
  const { fake, runtime } = createFakeRuntime();
  const handlers = createWsHandlers(
    createMockService(() => ({ kind: 'single', status: 200, result: {} })),
    {
      heartbeatMs: 10,
      connectionInitWaitMs: 5,
    },
    runtime,
  );
  const conn = createMockConnection();
  await handlers.onMessage!(conn, new TextEncoder().encode('ignored before open'));
  expect(conn.closed).toBeUndefined();
  handlers.onOpen!(conn, mockContext);
  const timers = [...fake.timers.values()];
  timers[0]!.fn();
  expect(conn.closed?.code).toBe(4408);
  timers[1]!.fn();
  expect(conn.sent).toEqual([]);
  handlers.onClose!(conn, { code: 1000 } as CloseEvent);
  expect(fake.activeTimerCount).toBe(0);

  const live = createMockConnection();
  handlers.onOpen!(live, mockContext);
  await handlers.onMessage!(
    live,
    new TextEncoder().encode(encodeFrame({ type: GQL_CONNECTION_INIT })),
  );
  expect(decodeFrame(live.sent[0]!)?.type).toBe(GQL_CONNECTION_ACK);
  live.send = () => {
    throw new Error('closed writer');
  };
  expect(() => fake.runTimers()).not.toThrow();
  handlers.onClose!(live, { code: 1000 } as CloseEvent);
  expect(fake.activeTimerCount).toBe(0);
});

it('refuses a scalar onConnect failure without exposing the thrown value', async () => {
  const { runtime } = createFakeRuntime();
  const handlers = createWsHandlers(
    createMockService(() => ({ kind: 'single', status: 200, result: {} })),
    {
      onConnect: () => {
        throw 'private failure';
      },
    },
    runtime,
  );
  const conn = createMockConnection();
  handlers.onOpen!(conn, mockContext);
  await handlers.onMessage!(conn, encodeFrame({ type: GQL_CONNECTION_INIT }));
  expect(conn.closed).toEqual({ code: 4403, reason: 'Forbidden' });
  handlers.onClose!(conn, { code: 1000 } as CloseEvent);
});

it('refuses array variables with an error frame for the id, and never subscribes', async () => {
  let subscribed = 0;
  const { runtime } = createFakeRuntime();
  const handlers = createWsHandlers(
    createMockService(() => {
      subscribed++;
      return { kind: 'single', status: 200, result: {} };
    }),
    {},
    runtime,
  );
  const conn = createMockConnection();
  await init(handlers, conn);
  await handlers.onMessage!(
    conn,
    encodeFrame({ type: GQL_SUBSCRIBE, id: 'array', payload: { query: '{ x }', variables: [] } }),
  );
  // The refusal answers the id with the same message and code the HTTP route
  // uses, the socket stays open, and the id is free again.
  expect(conn.closed).toBeUndefined();
  expect(subscribed).toBe(0);
  expect(conn.sent.slice(1)).toEqual([
    JSON.stringify({
      type: GQL_ERROR,
      id: 'array',
      payload: [
        { message: 'Variables must be a JSON object', extensions: { code: 'INVALID_VARIABLES' } },
      ],
    }),
  ]);
  await handlers.onMessage!(
    conn,
    encodeFrame({ type: GQL_SUBSCRIBE, id: 'array', payload: { query: '{ x }' } }),
  );
  expect(subscribed).toBe(1);
  handlers.onClose!(conn, { code: 1000 } as CloseEvent);
});

it('allows close before open and repeat close after init', async () => {
  const { fake, runtime } = createFakeRuntime();
  const handlers = createWsHandlers(
    createMockService(() => ({ kind: 'single', status: 200, result: {} })),
    {},
    runtime,
  );
  const conn = createMockConnection();
  handlers.onClose!(conn, { code: 1000 } as CloseEvent);
  await init(handlers, conn);
  handlers.onClose!(conn, { code: 1000 } as CloseEvent);
  handlers.onClose!(conn, { code: 1000 } as CloseEvent);
  expect(fake.activeTimerCount).toBe(0);
});

describe('onConnect answers and deadline', () => {
  const service = createMockService(() => ({ kind: 'single', status: 200, result: { data: {} } }));
  it.each([true, undefined, false, null, 1, 'true'] as const)(
    'accepts only true or no answer (%s)',
    async (answer) => {
      const { fake, runtime } = createFakeRuntime();
      const handlers = createWsHandlers(
        service,
        { onConnect: () => Promise.resolve(answer as boolean | undefined) },
        runtime,
      );
      const conn = createMockConnection();
      await init(handlers, conn);
      expect(fake.activeTimerCount).toBe(0);
      if (answer === true || answer === undefined) {
        expect(conn.sent.map(decodeFrame)).toEqual([{ type: GQL_CONNECTION_ACK }]);
        expect(conn.closed).toBeUndefined();
      } else {
        expect(conn.closed).toEqual({ code: 4403, reason: 'Forbidden' });
        expect(conn.sent).toEqual([]);
      }
    },
  );

  it('keeps the init timer armed until onConnect answers', async () => {
    const { fake, runtime } = createFakeRuntime();
    let answer!: (value: boolean) => void;
    const handlers = createWsHandlers(
      service,
      {
        onConnect: () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      },
      runtime,
    );
    const conn = createMockConnection();
    const pending = init(handlers, conn);
    expect(conn.sent).toEqual([]);
    fake.runTimers();
    expect(conn.closed?.code).toBe(4408);
    answer(true);
    await pending;
    expect(conn.sent).toEqual([]);

    const accepted = createMockConnection();
    const accepting = init(handlers, accepted);
    answer(true);
    await accepting;
    fake.runTimers();
    expect(accepted.sent.map(decodeFrame)).toEqual([{ type: GQL_CONNECTION_ACK }]);
    expect(accepted.closed).toBeUndefined();
  });

  it('warns at most once per minute with the previous omitted count', async () => {
    const { runtime } = createFakeRuntime();
    let time = 0;
    runtime.hrtime = () => time;
    const warnings: string[] = [];
    const handlers = createWsHandlers(
      service,
      { onConnect: () => Promise.reject(new Error('auth unavailable')) },
      runtime,
      null,
      {
        error: () => {},
        warn: (message) => {
          warnings.push(message);
        },
      },
    );
    for (time of [0, 1, 59_999, 60_000]) {
      const conn = createMockConnection();
      handlers.onOpen!(conn, mockContext);
      await handlers.onMessage!(
        conn,
        encodeFrame({ type: GQL_CONNECTION_INIT, payload: { token: 'private' } }),
      );
      expect(conn.closed).toEqual({ code: 4403, reason: 'Forbidden' });
    }
    expect(warnings).toEqual([
      'GraphQL onConnect failed: auth unavailable',
      'GraphQL onConnect failed: auth unavailable (2 omitted)',
    ]);
  });
});

it('acknowledges in the same turn without onConnect, for a subscribe sent right behind the init', async () => {
  const { runtime } = createFakeRuntime();
  const handlers = createWsHandlers(
    createMockService(() => ({ kind: 'single', status: 200, result: { data: {} } })),
    {},
    runtime,
  );
  const conn = createMockConnection();
  handlers.onOpen!(conn, mockContext);
  const init = handlers.onMessage!(conn, encodeFrame({ type: GQL_CONNECTION_INIT }));
  const subscribe = handlers.onMessage!(
    conn,
    encodeFrame({ type: GQL_SUBSCRIBE, id: '1', payload: { query: '{ hello }' } }),
  );
  await Promise.all([init, subscribe]);
  expect(conn.closed).toBeUndefined();
  expect(conn.sent.map((frame) => decodeFrame(frame)!.type)).toEqual([
    GQL_CONNECTION_ACK,
    GQL_NEXT,
    GQL_COMPLETE,
  ]);
});

it('warns once, by kind, when onConnect answers something other than a boolean', async () => {
  const warnings: string[] = [];
  const handlers = createWsHandlers(
    createMockService(() => ({ kind: 'single', status: 200, result: { data: {} } })),
    { onConnect: () => 'private-answer' as unknown as boolean },
    createFakeRuntime().runtime,
    null,
    { error: () => {}, warn: (message) => void warnings.push(message) },
  );
  for (let attempt = 0; attempt < 3; attempt++) {
    const conn = createMockConnection();
    await init(handlers, conn);
    expect(conn.closed).toEqual({ code: 4403, reason: 'Forbidden' });
  }
  expect(warnings).toEqual([expect.stringContaining('received a string')]);
  expect(warnings[0]).not.toContain('private-answer');
});

it('calls onConnect on the transport options object', async () => {
  class Options {
    readonly #accept = true;
    onConnect(): boolean {
      return this.#accept;
    }
  }
  const conn = createMockConnection();
  const handlers = createWsHandlers(
    createMockService(() => ({ kind: 'single', status: 200, result: { data: {} } })),
    new Options(),
    createFakeRuntime().runtime,
  );
  await init(handlers, conn);
  expect(conn.sent.map(decodeFrame)).toEqual([{ type: GQL_CONNECTION_ACK }]);
  expect(conn.closed).toBeUndefined();
});
