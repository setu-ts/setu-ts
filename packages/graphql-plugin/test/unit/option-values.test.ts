import { describe, expect, it } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { oddValues, refusedValues } from '../../../common/test/fixtures/odd-values.ts';
import * as graphql from 'graphql';
import { CAPABILITIES } from '@setu-ts/common';
import type {
  IServiceRegistry,
  IWebSocketConnection,
  IWebSocketService,
  WebSocketHandlers,
} from '@setu-ts/common';
import { adaptGraphqlModule, GraphqlService } from '../../src/index.ts';
import { ApqResolver } from '../../src/apq/apq-resolver.ts';
import type { GraphqlModuleLike, GraphqlSchemaLike } from '../../src/interfaces/graphql-runtime.ts';
import type { GraphqlServiceOptions } from '../../src/services/graphql-service.ts';
import { GraphqlPlugin } from '../../src/index.ts';
import type {
  GraphqlPluginOptions,
  GraphqlApqOptions,
  GraphqlSubscriptionsOptions,
  GraphqlWsTransportOptions,
  GraphqlSseTransportOptions,
} from '../../src/interfaces/options.ts';

type Case =
  | {
      kind: Parameters<typeof refusedValues>[0];
      accept?: readonly string[];
      refuse?: readonly string[];
      control: unknown;
      message?: string;
    }
  | { skip: string };

function checkOptions(
  cases: Record<string, Case>,
  build: (key: string, value: unknown) => unknown,
) {
  for (const [key, row] of Object.entries(cases)) {
    if ('skip' in row) continue;
    const refused = [
      ...refusedValues(row.kind, row.accept),
      ...oddValues.filter(({ label }) => row.refuse?.includes(label)),
    ];
    it.each(refused)(`requires an allowed ${key} ($label)`, ({ make }) => {
      const value = make();
      if (value instanceof Promise) void value.catch(() => {});
      expect(() => build(key, value)).toThrow(row.message ?? key);
    });
    it(`accepts ${key}`, () => {
      expect(() => build(key, row.control)).not.toThrow();
    });
  }
}

const optional = ['undefined'];

const settings = { typeDefs: 'type Query { health: String }', resolvers: {} };
const boolean = { kind: 'boolean', accept: optional, control: false } as const;
const number = {
  kind: 'number',
  accept: optional,
  refuse: ['negative', 'fraction'],
  control: 0,
} as const;
const fn = { kind: 'func', accept: optional, control: () => undefined } as const;
const path = { kind: 'path', accept: optional, control: '/operation' } as const;
const nestedOptions = { kind: 'object', accept: optional, control: {} } as const;
const switchable = { ...nestedOptions, accept: [...optional, 'false'] } as const;
const plugin = {
  typeDefs: {
    kind: 'text',
    accept: ['text with trailing format character'],
    control: `\n  ${settings.typeDefs}\n`,
  },
  resolvers: { kind: 'record', control: {} },
  schema: { skip: 'Injected GraphQL schema, checked by the runtime.' },
  path,
  graphiql: boolean,
  introspection: boolean,
  maxDepth: number,
  maxNodes: number,
  maxTokens: number,
  maxNestingDepth: number,
  validationRules: { kind: 'functionList', accept: optional, control: [() => ({})] },
  maskInternalErrors: boolean,
  formatError: fn,
  documentCacheSize: number,
  buildContext: fn,
  rootValue: { skip: 'Arbitrary resolver data, including null.' },
  graphqlModule: { skip: 'Injected module, checked by the runtime adapter.' },
  subscriptions: nestedOptions,
  apq: switchable,
  maxBatchSize: number,
} satisfies Record<keyof Required<GraphqlPluginOptions>, Case>;
const transports = {
  websocket: switchable,
  sse: switchable,
} satisfies Record<keyof Required<GraphqlSubscriptionsOptions>, Case>;
const heartbeat = { kind: 'timerMs', accept: [...optional, 'zero'], control: 0 } as const;
const ws = {
  path,
  connectionInitWaitMs: { kind: 'timerMs', accept: optional, control: 100 },
  heartbeatMs: heartbeat,
  onConnect: fn,
} satisfies Record<keyof Required<GraphqlWsTransportOptions>, Case>;
const sse = { path, heartbeatMs: heartbeat } satisfies Record<
  keyof Required<GraphqlSseTransportOptions>,
  Case
>;
const apq = {
  ttlSeconds: { kind: 'number', accept: optional, refuse: ['zero', 'negative'], control: 0.5 },
  maxEntries: {
    kind: 'number',
    accept: optional,
    refuse: ['zero', 'negative', 'fraction'],
    control: 1,
  },
} satisfies Record<keyof Required<GraphqlApqOptions>, Case>;

const service = {
  endpoint: { ...path, accept: [] },
  documentCacheSize: { ...number, accept: [] },
  validationRules: plugin.validationRules,
  maxDepth: { ...number, accept: [] },
  maxNodes: number,
  maxTokens: number,
  maxNestingDepth: number,
  introspection: { ...boolean, accept: [] },
  maskInternalErrors: { ...boolean, accept: [] },
  formatError: fn,
  buildContext: fn,
  rootValue: plugin.rootValue,
  logger: { skip: 'Injected logger.' },
  serviceRegistry: { skip: 'Injected registry.' },
} satisfies Record<keyof Required<GraphqlServiceOptions>, Case>;

const graphqlModule = graphql as unknown as GraphqlModuleLike;
const runtime = adaptGraphqlModule(graphqlModule);
const schema = graphql.buildSchema(settings.typeDefs) as unknown as GraphqlSchemaLike;

describe('GraphQL options object', () => {
  it.each(refusedValues('object'))('requires an object ($label)', ({ make }) => {
    const value = make() as never;
    void Promise.resolve(value).catch(() => {});
    expect(() => GraphqlPlugin(value)).toThrow(/must be/);
    expect(() => new GraphqlService(runtime, schema, value)).toThrow(/must be/);
  });
});

describe('GraphQL option values', () => {
  checkOptions(plugin, (key, value) => GraphqlPlugin({ ...settings, [key]: value }));
  it('accepts subscriptions with both transports disabled', () => {
    expect(() =>
      GraphqlPlugin({ ...settings, subscriptions: { websocket: false, sse: false } }),
    ).not.toThrow();
  });
  describe('subscriptions', () =>
    checkOptions(transports, (key, value) =>
      GraphqlPlugin({ ...settings, subscriptions: { [key]: value } }),
    ));
  describe('service', () =>
    checkOptions(
      service,
      (key, value) =>
        new GraphqlService(runtime, schema, {
          endpoint: '/graphql',
          documentCacheSize: 20,
          maxDepth: 10,
          introspection: true,
          maskInternalErrors: true,
          serviceRegistry: {} as IServiceRegistry,
          [key]: value,
        }),
    ));
  describe('APQ resolver', () =>
    checkOptions(
      apq,
      (key, value) => new ApqResolver(null, globalThis.crypto.subtle, { [key]: value }),
    ));
  describe('WebSocket', () =>
    checkOptions(ws, (key, value) =>
      GraphqlPlugin({
        ...settings,
        subscriptions: { websocket: { [key]: value } },
      }),
    ));
  describe('SSE', () =>
    checkOptions(sse, (key, value) =>
      GraphqlPlugin({
        ...settings,
        subscriptions: { sse: { [key]: value } },
      }),
    ));
  describe('APQ', () =>
    checkOptions(apq, (key, value) =>
      GraphqlPlugin({
        ...settings,
        apq: { [key]: value },
      }),
    ));
});

it.each([
  ['async object', () => Promise.resolve({ message: 'formatted' }), 'formatted'],
  ['missing object', () => Promise.resolve(undefined), 'Internal server error'],
  ['rejection', () => Promise.reject(new Error('formatter unavailable')), 'Internal server error'],
  [
    'throw',
    () => {
      throw new Error('formatter unavailable');
    },
    'Internal server error',
  ],
] as const)(
  'returns the allowed formatError answer (%s) over HTTP and SSE',
  async (_label, formatError, message) => {
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        GraphqlPlugin({
          typeDefs:
            'type Query { echo: String, fault: String } type Subscription { fault: String }',
          resolvers: {
            Query: {
              echo: (_parent, _args, context) => (context as { echo: string }).echo,
              fault: () => {
                throw new Error('resolver unavailable');
              },
            },
            Subscription: {
              fault: {
                subscribe: async function* () {
                  yield {};
                },
                resolve: () => {
                  throw new Error('resolver unavailable');
                },
              },
            },
          },
          subscriptions: { websocket: false },
          buildContext: () => Promise.resolve({ echo: 'built' }),
          formatError,
        }),
      ],
    });
    await app.start();
    try {
      const http = await app.inject({
        method: 'POST',
        url: '/graphql',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ echo fault }' }),
      });
      expect(http.statusCode).toBe(200);
      expect(http.json()).toMatchObject({
        data: { echo: 'built', fault: null },
        errors: [{ message }],
      });
      const sse = await app.fetch(
        new Request('http://localhost/graphql/stream', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
          body: JSON.stringify({ query: 'subscription { fault }' }),
        }),
      );
      expect(sse.status).toBe(200);
      const frames = await sse.text();
      expect(frames).toContain(`"message":"${message}"`);
      expect(frames).toContain('event: complete');
    } finally {
      await app.stop();
    }
  },
);

it.each([
  [() => Promise.resolve({ message: 'formatted' }), 'formatted'],
  [() => Promise.resolve('plain text'), 'Internal server error'],
  [() => Promise.reject(new Error('formatter unavailable')), 'Internal server error'],
] as const)(
  'sends the formatted or masked GraphQL WebSocket error',
  async (formatError, message) => {
    let handlers: WebSocketHandlers | undefined;
    const websocket = {
      available: true,
      route: (_path: string, callbacks: WebSocketHandlers) => {
        handlers = callbacks;
      },
    } as unknown as IWebSocketService;
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        {
          name: 'websocket',
          version: '0.0.0',
          provides: [CAPABILITIES.WEBSOCKET],
          register: (ctx) => {
            ctx.services.register<IWebSocketService>(CAPABILITIES.WEBSOCKET, websocket);
          },
        },
        GraphqlPlugin({
          ...settings,
          resolvers: {
            Query: {
              health: () => {
                throw new Error('resolver unavailable');
              },
            },
          },
          graphqlModule,
          formatError,
          subscriptions: { sse: false },
        }),
      ],
    });
    await app.start();
    const sent: unknown[] = [];
    const conn = {
      id: 'connection',
      data: new Map(),
      isOpen: true,
      send: (text: string) => {
        sent.push(JSON.parse(text) as unknown);
      },
      close: () => {},
    } as unknown as IWebSocketConnection;
    try {
      if (handlers === undefined) throw new Error('Expected a GraphQL WebSocket route.');
      handlers.onOpen?.(conn, {
        url: 'ws://localhost/graphql/ws',
        path: '/graphql/ws',
        query: {},
        headers: new Headers(),
      });
      await handlers.onMessage?.(conn, JSON.stringify({ type: 'connection_init' }));
      await handlers.onMessage?.(
        conn,
        JSON.stringify({ type: 'subscribe', id: 'one', payload: { query: '{ health }' } }),
      );
      expect(sent).toEqual([
        { type: 'connection_ack' },
        expect.objectContaining({
          type: 'next',
          payload: expect.objectContaining({ errors: [expect.objectContaining({ message })] }),
        }),
        { type: 'complete', id: 'one' },
      ]);
    } finally {
      handlers?.onClose?.(conn, { code: 1000, reason: '' });
      await app.stop();
    }
  },
);

it.each([
  [{ variables: { '': 1 } }, 200],
  [{ variables: { ' x': 1 } }, 200],
  [{ variables: null }, 200],
  [{ operationName: null }, 200],
  [{ extensions: null }, 200],
  [{ variables: 42 }, 400],
  [{ variables: [] }, 400],
  [{ operationName: 42 }, 400],
  [{ extensions: 'invalid' }, 400],
  [{ extensions: [] }, 400],
] as const)(
  'handles GraphQL request fields %j over HTTP and through the service',
  async (members, status) => {
    const typeDefs = 'type Query { health: String }';
    const options = {
      typeDefs,
      resolvers: { Query: { health: () => 'ok' } },
      graphqlModule,
    };
    const app = createApplication({ plugins: [RuntimePlugin(), GraphqlPlugin(options)] });
    await app.start();
    try {
      const input = { query: '{ health }', ...members };
      const response = await app.inject({
        method: 'POST',
        url: '/graphql',
        headers: {
          'content-type': 'application/json',
          accept: 'application/graphql-response+json',
        },
        body: JSON.stringify(input),
      });
      expect(response.statusCode).toBe(status);
      const svc = app.services.get(CAPABILITIES.GRAPHQL);
      const exec = await svc.execute(input as Parameters<typeof svc.execute>[0]);
      const sub = await svc.subscribe(input as Parameters<typeof svc.subscribe>[0]);
      expect(exec.status).toBe(status);
      expect(sub.status).toBe(status);
      expect(sub.kind).toBe(status === 200 ? 'single' : 'error');
      if (sub.kind === 'stream') throw new Error('Expected a single GraphQL result.');
      if (status === 200) {
        for (const result of [response.json(), exec.result, sub.result]) {
          expect(result).toEqual({ data: { health: 'ok' } });
        }
      } else {
        for (const result of [response.json(), exec.result, sub.result]) {
          expect(result).toMatchObject({ errors: [{ message: expect.any(String) }] });
        }
      }
    } finally {
      await app.stop();
    }
  },
);

it.each([
  [
    'throw',
    () => {
      throw new Error('formatter failed');
    },
  ],
  ['reject', () => Promise.reject(new Error('formatter failed'))],
  ['missing object', () => Promise.resolve(undefined)],
] as const)(
  'logs one formatter error and sends a fixed answer on %s',
  async (_name, formatError) => {
    const logs: string[] = [];
    const service = new GraphqlService(runtime, schema, {
      endpoint: '/graphql',
      documentCacheSize: 20,
      maxDepth: 10,
      introspection: true,
      maskInternalErrors: true,
      serviceRegistry: {} as IServiceRegistry,
      formatError,
      logger: {
        error: (message) => {
          logs.push(message);
        },
      },
    });
    const result = await service.execute({ query: '{ unknownField }' });
    expect(result.result.errors).toEqual([
      { message: 'Internal server error', extensions: { code: 'INTERNAL_SERVER_ERROR' } },
    ]);
    expect(logs).toEqual(['GraphQL error could not be formatted']);
  },
);

it('calls GraphQL context, formatting and field methods on their original objects', async () => {
  const queryFields = {
    health(_parent: unknown, _args: unknown, context: unknown) {
      expect(this).toBe(queryFields);
      return (context as { value: string }).value;
    },
    fault() {
      throw new Error('unavailable');
    },
  };
  class Options {
    readonly typeDefs = 'type Query { health: String, fault: String }';
    readonly resolvers = { Query: queryFields };
    readonly graphqlModule = graphqlModule;
    readonly #label = 'receiver';
    buildContext(): Promise<{ value: string }> {
      return Promise.resolve({ value: this.#label });
    }
    formatError(): Promise<{ message: string }> {
      return Promise.resolve({ message: this.#label });
    }
  }
  const app = createApplication({ plugins: [RuntimePlugin(), GraphqlPlugin(new Options())] });
  await app.start();
  try {
    const result = await app.inject({
      method: 'POST',
      url: '/graphql',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '{ health fault }' }),
    });
    expect(result.json()).toMatchObject({
      data: { health: 'receiver', fault: null },
      errors: [{ message: 'receiver' }],
    });
  } finally {
    await app.stop();
  }
});

it('serves ordinary queries when APQ is disabled', async () => {
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      GraphqlPlugin({
        ...settings,
        resolvers: { Query: { health: () => 'ok' } },
        graphqlModule,
        apq: false,
      }),
    ],
  });
  await app.start();
  try {
    for (const extensions of [
      undefined,
      { persistedQuery: { version: 1, sha256Hash: '0'.repeat(64) } },
    ]) {
      const response = await app.inject({
        method: 'POST',
        url: '/graphql',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: '{ health }', extensions }),
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ data: { health: 'ok' } });
    }
  } finally {
    await app.stop();
  }
});
