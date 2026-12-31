/**
 * Request parsing across the transports: GET parameters with an empty value
 * count as absent, and a member of the wrong type is refused exactly as the
 * HTTP route refuses it — through the shared parsers, on SSE and WebSocket.
 */

import { describe, expect, it } from 'vitest';
import type {
  GraphqlOperationContext,
  GraphqlRequestParams,
  GraphqlSubscriptionOutcome,
  IGraphqlService,
  IRequest,
  IRequestContext,
  IResponse,
  IServiceRegistry,
  IWebSocketConnection,
} from '@setu-ts/common';
import { parseGetQuery, parseRequestMembers } from '../../src/http/request-parser.ts';
import { createSseHandler } from '../../src/transports/sse/graphql-sse-handler.ts';
import { createWsHandlers } from '../../src/transports/ws/graphql-ws-handler.ts';
import {
  encodeFrame,
  GQL_CONNECTION_INIT,
  GQL_ERROR,
  GQL_SUBSCRIBE,
} from '../../src/transports/ws/ws-protocol.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

describe('parseGetQuery', () => {
  it('treats an EMPTY variables= and extensions= as absent', () => {
    const params = parseGetQuery({ query: '{ hello }', variables: '', extensions: '' });
    expect(params).toEqual({ query: '{ hello }' });
  });

  it('keeps a non-empty variables and extensions', () => {
    const params = parseGetQuery({
      query: '{ hello }',
      variables: '{"id":"1"}',
      extensions: '{"persistedQuery":{"version":1}}',
    });
    expect(params.variables).toEqual({ id: '1' });
    expect(params.extensions).toEqual({ persistedQuery: { version: 1 } });
  });

  it.each([
    [{ variables: 'not json' }, 'INVALID_VARIABLES', 'Invalid JSON in variables parameter'],
    [{ variables: '[1,2]' }, 'INVALID_VARIABLES', 'Variables must be a JSON object'],
    [{ variables: '42' }, 'INVALID_VARIABLES', 'Variables must be a JSON object'],
    [{ extensions: 'not json' }, 'INVALID_EXTENSIONS', 'Invalid JSON in extensions parameter'],
    [{ extensions: '[]' }, 'INVALID_EXTENSIONS', 'Extensions must be a JSON object'],
  ] as const)('refuses %j with %s', (members, code, message) => {
    let thrown: { code?: string; message?: string } | undefined;
    try {
      parseGetQuery({ query: '{ hello }', ...members });
    } catch (error) {
      thrown = error as { code?: string; message?: string };
    }
    expect(thrown?.code).toBe(code);
    expect(thrown?.message).toBe(message);
  });
});

describe('parseRequestMembers', () => {
  it('treats null members as absent', () => {
    expect(parseRequestMembers({ operationName: null, variables: null, extensions: null })).toEqual(
      {},
    );
  });

  it.each([
    [{ variables: 42 }, 'INVALID_VARIABLES', 'Variables must be a JSON object'],
    [{ variables: [] }, 'INVALID_VARIABLES', 'Variables must be a JSON object'],
    [{ variables: 'x' }, 'INVALID_VARIABLES', 'Variables must be a JSON object'],
    [{ extensions: 'invalid' }, 'INVALID_EXTENSIONS', 'Extensions must be a JSON object'],
    [{ extensions: [] }, 'INVALID_EXTENSIONS', 'Extensions must be a JSON object'],
    [{ operationName: 42 }, 'BAD_REQUEST', 'Operation name must be a string'],
  ] as const)('refuses %j with %s', (members, code, message) => {
    let thrown: { code?: string; message?: string } | undefined;
    try {
      parseRequestMembers(members as Record<string, unknown>);
    } catch (error) {
      thrown = error as { code?: string; message?: string };
    }
    expect(thrown?.code).toBe(code);
    expect(thrown?.message).toBe(message);
  });
});

const decoder = new TextDecoder();

function createMockService(
  subscribeImpl: (
    params: GraphqlRequestParams,
    ctx?: GraphqlOperationContext,
  ) => GraphqlSubscriptionOutcome,
): IGraphqlService {
  return {
    execute: () => Promise.resolve({ status: 200, result: { data: {} } }),
    subscribe: (params: GraphqlRequestParams, ctx?: GraphqlOperationContext) =>
      Promise.resolve(subscribeImpl(params, ctx)),
    get endpoint() {
      return '/graphql';
    },
    get cachedDocumentCount() {
      return 0;
    },
  };
}

function createMockResponse() {
  const captures: {
    status?: number;
    headers: Map<string, string>;
    body?: Uint8Array;
    stream?: ReadableStream<Uint8Array>;
  } = { headers: new Map() };
  const mock = {
    status: (s: number) => {
      captures.status = s;
      return mock;
    },
    header: (k: string, v: string) => {
      captures.headers.set(k, v);
      return mock;
    },
    send: (b?: Uint8Array) => {
      if (b) captures.body = b;
      return mock as unknown as IResponse;
    },
    stream: (s: ReadableStream<Uint8Array>) => {
      captures.stream = s;
      return mock as unknown as IResponse;
    },
  } as unknown as IResponse;
  return { mock, captures };
}

function createMockRequest(opts: {
  body?: unknown;
  query?: Record<string, string>;
  response: IResponse;
}): IRequestContext {
  return {
    request: {
      json: () => Promise.resolve(opts.body),
      headers: new Headers({ 'content-type': 'application/json' }),
      method: 'POST',
    } as unknown as IRequest,
    query: opts.query ?? {},
    response: opts.response,
    services: {
      register: () => {},
      registerFactory: () => {},
      get: () => ({}) as never,
      getAll: () => [],
      has: () => false,
      unregister: () => true,
    } as unknown as IServiceRegistry,
    url: new URL('http://localhost/graphql'),
    method: 'POST',
    body: null,
    signal: undefined,
    user: undefined,
    tenant: undefined,
  } as unknown as IRequestContext;
}

describe('SSE member refusals', () => {
  it.each([
    [
      'POST',
      { body: { query: '{ hello }', operationName: 42 } },
      'BAD_REQUEST',
      'Operation name must be a string',
    ],
    [
      'POST',
      { body: { query: '{ hello }', extensions: 'invalid' } },
      'INVALID_EXTENSIONS',
      'Extensions must be a JSON object',
    ],
    [
      'POST',
      { body: { query: '{ hello }', extensions: [] } },
      'INVALID_EXTENSIONS',
      'Extensions must be a JSON object',
    ],
  ] as const)(
    'wrong-type POST members are buffered 400s (%s)',
    async (_label, input, code, message) => {
      let subscribed = 0;
      const service = createMockService(() => {
        subscribed++;
        return { kind: 'single', status: 200, result: { data: {} } };
      });
      const { mock, captures } = createMockResponse();
      const ctx = createMockRequest({ ...input, response: mock });
      const { post } = createSseHandler(service, createFakeRuntime().runtime);
      await post(ctx);

      expect(captures.status).toBe(400);
      expect(captures.stream).toBeUndefined();
      expect(JSON.parse(decoder.decode(captures.body!))).toEqual({
        errors: [{ message, extensions: { code } }],
      });
      expect(subscribed).toBe(0);
    },
  );

  it('treats null members as absent and subscribes', async () => {
    let received: GraphqlRequestParams | undefined;
    const service = createMockService((params) => {
      received = params;
      return { kind: 'single', status: 200, result: { data: {} } };
    });
    const { mock, captures } = createMockResponse();
    const ctx = createMockRequest({
      body: { query: '{ hello }', operationName: null, variables: null, extensions: null },
      response: mock,
    });
    const { post } = createSseHandler(service, createFakeRuntime().runtime);
    await post(ctx);

    expect(captures.status).toBe(200);
    expect(captures.stream).toBeDefined();
    expect(received).toEqual({ query: '{ hello }' });
  });

  it('accepts an EMPTY variables= and extensions= over GET', async () => {
    let received: GraphqlRequestParams | undefined;
    const service = createMockService((params) => {
      received = params;
      return { kind: 'single', status: 200, result: { data: {} } };
    });
    const { mock, captures } = createMockResponse();
    const ctx = createMockRequest({
      query: { query: '{ hello }', variables: '', extensions: '' },
      response: mock,
    });
    const { get } = createSseHandler(service, createFakeRuntime().runtime);
    await get(ctx);

    expect(captures.status).toBe(200);
    expect(received).toEqual({ query: '{ hello }' });
  });
});

describe('WebSocket member refusals', () => {
  type MockConn = ReturnType<typeof createMockConnection>;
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

  const context = {
    url: 'ws://localhost/graphql/ws',
    path: '/graphql/ws',
    query: {},
    headers: new Headers(),
  };

  /** Open a connection and drive init + ack. */
  async function init(handlers: ReturnType<typeof createWsHandlers>, conn: MockConn) {
    handlers.onOpen!(conn, context);
    await handlers.onMessage!(conn, encodeFrame({ type: GQL_CONNECTION_INIT }));
  }

  it.each([
    [{ variables: 42 }, 'INVALID_VARIABLES', 'Variables must be a JSON object'],
    [{ variables: [] }, 'INVALID_VARIABLES', 'Variables must be a JSON object'],
    [{ extensions: 'invalid' }, 'INVALID_EXTENSIONS', 'Extensions must be a JSON object'],
    [{ operationName: 42 }, 'BAD_REQUEST', 'Operation name must be a string'],
  ] as const)(
    'refuses %j with an error frame for the id, socket open, operation not run',
    async (member, code, message) => {
      let subscribed = 0;
      const handlers = createWsHandlers(
        createMockService(() => {
          subscribed++;
          return { kind: 'single', status: 200, result: { data: {} } };
        }),
        {},
        createFakeRuntime().runtime,
      );
      const conn = createMockConnection();
      await init(handlers, conn);

      await handlers.onMessage!(
        conn,
        encodeFrame({
          type: GQL_SUBSCRIBE,
          id: 'one',
          payload: { query: '{ hello }', ...member },
        }),
      );

      expect(conn.closed).toBeUndefined();
      expect(subscribed).toBe(0);
      expect(conn.sent).toContain(
        JSON.stringify({
          type: GQL_ERROR,
          id: 'one',
          payload: [{ message, extensions: { code } }],
        }),
      );

      // The id is free again: a well-formed subscribe on the same id runs.
      await handlers.onMessage!(
        conn,
        encodeFrame({ type: GQL_SUBSCRIBE, id: 'one', payload: { query: '{ hello }' } }),
      );
      expect(subscribed).toBe(1);
      handlers.onClose!(conn, { code: 1000 } as CloseEvent);
    },
  );

  it('treats null members as absent and subscribes', async () => {
    let received: GraphqlRequestParams | undefined;
    const handlers = createWsHandlers(
      createMockService((params) => {
        received = params;
        return { kind: 'single', status: 200, result: { data: {} } };
      }),
      {},
      createFakeRuntime().runtime,
    );
    const conn = createMockConnection();
    await init(handlers, conn);
    await handlers.onMessage!(
      conn,
      encodeFrame({
        type: GQL_SUBSCRIBE,
        id: 'one',
        payload: { query: '{ hello }', operationName: null, variables: null, extensions: null },
      }),
    );

    expect(received).toEqual({ query: '{ hello }' });
    handlers.onClose!(conn, { code: 1000 } as CloseEvent);
  });

  it('accepts the same well-formed members the HTTP route accepts', async () => {
    let received: GraphqlRequestParams | undefined;
    const handlers = createWsHandlers(
      createMockService((params) => {
        received = params;
        return { kind: 'single', status: 200, result: { data: {} } };
      }),
      {},
      createFakeRuntime().runtime,
    );
    const conn = createMockConnection();
    await init(handlers, conn);
    await handlers.onMessage!(
      conn,
      encodeFrame({
        type: GQL_SUBSCRIBE,
        id: 'one',
        payload: {
          query: '{ hello }',
          operationName: 'Hello',
          variables: { id: '1' },
          extensions: { persistedQuery: { version: 1 } },
        },
      }),
    );

    expect(received).toEqual({
      query: '{ hello }',
      operationName: 'Hello',
      variables: { id: '1' },
      extensions: { persistedQuery: { version: 1 } },
    });
    handlers.onClose!(conn, { code: 1000 } as CloseEvent);
  });
});
