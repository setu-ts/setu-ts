/**
 * Client interceptors: the plugin-wide `clientInterceptors` run before a
 * client's own `interceptors`, a client's interceptors ride a transport of
 * their own over the origin's ONE session, and `traceparent` is on the call
 * headers before any interceptor runs.
 *
 * The connect-node stand-in honours the real package's contract: ONE
 * transport per `createXTransport` call, every option passed through, and
 * interceptors wrapping the send the way connect-es composes them
 * (`reduceRight` over `(next) => (request) => next(request)`).
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import type {
  GrpcClientOptions,
  GrpcServiceDefinition,
  ITelemetryService,
  IServiceDiscovery,
} from '@setu-ts/common';

import { GrpcClients } from '../../src/client/grpc-client.ts';
import type { GrpcClientDeps } from '../../src/client/grpc-client.ts';
import { GrpcPlugin } from '../../src/plugin/grpc-plugin.ts';
import type { ClientTransportLike } from '../../src/interfaces/connect-runtime.ts';
import type {
  ConnectNodeModuleLike,
  Http2SessionLike,
} from '../../src/client/connect-node-loader.ts';
import { createFakeConnectRuntime } from '../fixtures/fake-connect-runtime.ts';

const BILLING: GrpcServiceDefinition = { typeName: 'billing.v1.BillingService', method: {} };

/** What the fake records about one transport it built. */
interface Built {
  readonly kind: 'connect' | 'grpc' | 'grpc-web';
  readonly options: Record<string, unknown>;
}

/** A `connect-es` request, as an interceptor sees it. */
interface SeenRequest {
  readonly header: Headers;
  readonly contextValues: unknown;
}

type Next = (request: SeenRequest) => Promise<unknown>;
/** The shape connect-es documents: `(next) => (request) => next(request)`. */
type RecordedInterceptor = (next: Next) => (request: SeenRequest) => Promise<unknown>;

/** An interceptor that records each request's headers on the way through. */
function recording(seen: SeenRequest[]): RecordedInterceptor {
  return (next) => (request) => {
    seen.push(request);
    return next(request);
  };
}

/** A `connect-node` stand-in: one transport per factory call, options kept. */
function fakeNode(send: Next = () => Promise.resolve('ok')): {
  module: ConnectNodeModuleLike;
  built: Built[];
  sessions: Http2SessionLike[];
} {
  const built: Built[] = [];
  const sessions: Http2SessionLike[] = [];
  const factory =
    (kind: Built['kind']) =>
    (options: Record<string, unknown>): ClientTransportLike => {
      built.push({ kind, options });
      const interceptors =
        (options['interceptors'] as readonly RecordedInterceptor[] | undefined) ?? [];
      // connect-es composes the interceptor chain around the transport's own
      // send, so a request passes the list in order.
      const chain = interceptors.reduceRight<Next>((next, interceptor) => interceptor(next), send);
      return {
        unary(_method, _signal, _timeoutMs, header, _input, contextValues) {
          return chain({ header: new Headers(header), contextValues });
        },
        stream(_method, _signal, _timeoutMs, header, _input, contextValues) {
          return chain({ header: new Headers(header), contextValues });
        },
      };
    };
  return {
    built,
    sessions,
    module: {
      createConnectTransport: factory('connect'),
      createGrpcTransport: factory('grpc'),
      createGrpcWebTransport: factory('grpc-web'),
      Http2SessionManager: class {
        readonly #entry: { url: string; aborted: boolean };
        // connect-node's arity: (url, pingOptions?, http2SessionOptions?).
        constructor(url: string) {
          this.#entry = { url, aborted: false };
          sessions.push(this as unknown as Http2SessionLike);
        }
        abort(): void {
          this.#entry.aborted = true;
        }
        request(): Promise<never> {
          return Promise.reject(new Error('the fake transport never opens a stream'));
        }
        state(): string {
          return 'open';
        }
      },
    },
  };
}

function clients(
  overrides: Partial<GrpcClientDeps> = {},
  node = fakeNode(),
): { clients: GrpcClients; node: ReturnType<typeof fakeNode> } {
  return {
    node,
    clients: new GrpcClients({
      runtime: createFakeConnectRuntime(),
      loadNode: () => Promise.resolve(node.module),
      discovery: () => undefined,
      telemetry: () => undefined,
      targets: {},
      ...overrides,
    }),
  };
}

/** Sends one unary call through a client the way Connect's `createClient` would. */
async function call(client: unknown, header?: HeadersInit): Promise<unknown> {
  const { transport } = client as { transport: ClientTransportLike };
  return await transport.unary({}, undefined, undefined, header, {});
}

/** The transports built with an interceptor list, in build order. */
function interceptedOf(node: ReturnType<typeof fakeNode>): Built[] {
  return node.built.filter((built) => built.options['interceptors'] !== undefined);
}

/** The interceptor list a built transport carries. */
function listOf(built: Built | undefined): readonly unknown[] {
  return ((built?.options['interceptors'] ?? []) as readonly unknown[]).slice(0, -1);
}

describe('client interceptors — order and isolation', () => {
  it('runs the plugin-wide interceptors before the per-client ones', async () => {
    const order: string[] = [];
    const pluginWide: RecordedInterceptor[] = [
      (_next) => (_request) => {
        order.push('plugin-wide');
        return Promise.resolve('short-circuit');
      },
    ];
    const perClient: RecordedInterceptor[] = [
      (_next) => (_request) => {
        order.push('per-client');
        return Promise.resolve('never');
      },
    ];
    const { clients: c } = clients({ clientInterceptors: pluginWide });
    try {
      const client = c.client(BILLING, 'http://h:1', { interceptors: perClient });
      expect(await call(client)).toBe('short-circuit');
      // A plugin-wide interceptor that answers without `next` ends the chain:
      // the per-client one never sees the request.
      expect(order).toEqual(['plugin-wide']);
    } finally {
      c.close();
    }
  });

  it('reports the transport failure only after interceptors reach the send', async () => {
    const runtime = createFakeConnectRuntime();
    const instance = { id: 'ready', serviceName: 'billing', host: 'h', port: 1 };
    const report = vi.fn<IServiceDiscovery['report']>();
    const discovery: IServiceDiscovery = {
      pick: () => Promise.resolve(instance),
      resolve: () => Promise.resolve([instance]),
      resolveUrl: () => Promise.resolve(null),
      report,
      watch: () => Promise.resolve(() => {}),
    };
    const error = runtime.unavailable('call failed');
    const send = vi.fn(() => Promise.reject(error));
    let refuse = true;
    const interceptor: RecordedInterceptor = (next) => (request) =>
      refuse ? Promise.reject(error) : next(request);
    const { clients: c } = clients({ runtime, discovery: () => discovery }, fakeNode(send));
    try {
      const client = c.client(BILLING, 'billing', { interceptors: [interceptor] });
      await expect(call(client)).rejects.toBe(error);
      expect(send).not.toHaveBeenCalled();
      expect(report).not.toHaveBeenCalled();

      refuse = false;
      await expect(call(client)).rejects.toBe(error);
      expect(send).toHaveBeenCalledOnce();
      expect(report).toHaveBeenCalledExactlyOnceWith(instance, 'failure');
    } finally {
      c.close();
    }
  });

  it('reports a real transport error from the session after the interceptor runs', async () => {
    const { loadConnectModule } = await import('../../src/transports/connect-loader.ts');
    const { loadConnectNode } = await import('../../src/client/connect-node-loader.ts');
    const { ECHO_DESCRIPTOR_BASE64 } = await import('../fixtures/echo-descriptors.ts');
    const runtime = await loadConnectModule();
    const node = await loadConnectNode();
    const registry = runtime.reviveDescriptorSet(ECHO_DESCRIPTOR_BASE64);
    const definition = runtime.getService(registry, 'example.EchoService') as GrpcServiceDefinition;
    const instance = { id: 'ready', serviceName: 'echo', host: 'h', port: 1 };
    const report = vi.fn<IServiceDiscovery['report']>();
    const request = vi.fn(() => Promise.reject(new Error('session write failed')));
    const c = new GrpcClients({
      runtime,
      loadNode: () =>
        Promise.resolve({
          ...node,
          Http2SessionManager: class {
            authority = 'http://h:1';
            request = request;
            state = () => 'open';
            abort(): void {}
          },
        }),
      discovery: () => ({
        pick: () => Promise.resolve(instance),
        resolve: () => Promise.resolve([instance]),
        resolveUrl: () => Promise.resolve(null),
        report,
        watch: () => Promise.resolve(() => {}),
      }),
      telemetry: () => undefined,
      targets: {},
    });
    try {
      const client = c.client(definition, 'echo', { interceptors: [recording([])] }) as {
        echo(input: { message: string }): Promise<unknown>;
      };
      await expect(client.echo({ message: 'hello' })).rejects.toThrow('session write failed');
      expect(request).toHaveBeenCalledOnce();
      expect(report).toHaveBeenCalledExactlyOnceWith(instance, 'failure');
    } finally {
      c.close();
    }
  });

  it('passes the combined list to the transport, plugin-wide first', async () => {
    const pluginWide = [recording([])];
    const perClient = [recording([])];
    const { clients: c, node } = clients({ clientInterceptors: pluginWide });
    try {
      await call(c.client(BILLING, 'http://h:1', { interceptors: perClient }));
      const built = interceptedOf(node);
      expect(built).toHaveLength(1);
      const passed = built[0]?.options['interceptors'] as readonly unknown[];
      expect(passed).toHaveLength(3);
      expect(passed[0]).toBe(pluginWide[0]);
      expect(passed[1]).toBe(perClient[0]);
    } finally {
      c.close();
    }
  });

  it('gives two clients with different interceptors one session and their own transports', async () => {
    const seenA: SeenRequest[] = [];
    const seenB: SeenRequest[] = [];
    const a = recording(seenA);
    const b = recording(seenB);
    const { clients: c, node } = clients();
    try {
      const clientA = c.client(BILLING, 'http://h:1', { interceptors: [a] });
      const clientB = c.client(BILLING, 'http://h:1', { interceptors: [b] });
      expect(clientA).not.toBe(clientB);
      await call(clientA, { from: 'a' });
      await call(clientB, { from: 'b' });
      // One HTTP/2 session for the origin, under every transport.
      expect(node.sessions).toHaveLength(1);
      // The origin's shared transport, plus one per client — and only each
      // client's own interceptor on its transport.
      expect(node.built).toHaveLength(3);
      expect(node.built[0]?.options['interceptors']).toBeUndefined();
      expect(node.built[0]?.options['sessionManager']).toBe(node.sessions[0]);
      const built = interceptedOf(node);
      expect(built).toHaveLength(2);
      expect(listOf(built[0])).toEqual([a]);
      expect(listOf(built[1])).toEqual([b]);
      expect(built[0]?.options['sessionManager']).toBe(node.sessions[0]);
      expect(built[1]?.options['sessionManager']).toBe(node.sessions[0]);
      // Neither client saw the other's interceptor.
      expect(seenA).toHaveLength(1);
      expect(seenB).toHaveLength(1);
      expect(new Headers(seenA[0]?.header).get('from')).toBe('a');
      expect(new Headers(seenB[0]?.header).get('from')).toBe('b');
    } finally {
      c.close();
    }
  });

  it('keeps a client without interceptors on the shared per-origin transport', async () => {
    const { clients: c, node } = clients();
    try {
      const one = c.client(BILLING, 'http://h:1');
      const two = c.client(BILLING, 'http://h:1');
      expect(one).toBe(two);
      await call(one);
      await call(two);
      // One shared transport, no interceptors on it, one session.
      expect(node.built).toHaveLength(1);
      expect(node.built[0]?.options['interceptors']).toBeUndefined();
      expect(node.sessions).toHaveLength(1);
      expect(node.built[0]?.options['sessionManager']).toBe(node.sessions[0]);
    } finally {
      c.close();
    }
  });

  it('reuses one intercepted transport per origin and interceptor list', async () => {
    const a = recording([]);
    const { clients: c, node } = clients();
    try {
      const client = c.client(BILLING, 'http://h:1', { interceptors: [a] });
      await call(client);
      await call(client);
      // The second call rode the same transport: still one built for this
      // list (the origin's shared one beside it is the only other).
      expect(node.built).toHaveLength(2);
      expect(interceptedOf(node)).toHaveLength(1);
    } finally {
      c.close();
    }
  });

  it('computes the interceptor fragment once per client, not per attempt', async () => {
    const a = recording([]);
    let computations = 0;
    const { clients: c } = clients({
      observe: { onFragmentComputed: () => computations++ },
    });
    try {
      const client = c.client(BILLING, 'http://h:1', { interceptors: [a] });
      await call(client);
      await call(client);
      await call(client);
      // Creating the client hashed its interceptor list once; the attempts
      // read the fragment stored on the client.
      expect(computations).toBe(1);
    } finally {
      c.close();
    }
  });

  it('drops the intercepted transports of an evicted origin', async () => {
    const a = recording([]);
    const sizes: number[] = [];
    const { clients: c, node } = clients({
      observe: { onOriginEvicted: (size) => sizes.push(size) },
    });
    try {
      // One origin WITH interceptors, then MAX_CLIENT_ORIGINS (64) more
      // without any: only origin eviction can drop the intercepted entry, so
      // origin 1 — the least recently used when the 65th origin is built —
      // loses its session and its per-client transport with it. The
      // interceptor-transport bound (also 64) is never reached: one entry.
      const intercepted = c.client(BILLING, 'http://h:1', { interceptors: [a] });
      await call(intercepted);
      for (let port = 2; port <= 65; port++) {
        await call(c.client(BILLING, `http://h:${port}`));
      }
      expect(node.sessions).toHaveLength(65);
      // One shared transport per origin (65) plus the one intercepted.
      expect(node.built).toHaveLength(66);
      // Right after the eviction: the evicted origin's per-client transport
      // is out of the cache — it rode the evicted session and nothing may
      // hand it out again.
      expect(sizes).not.toHaveLength(0);
      expect(sizes[0]).toBe(0);
      // Calling the evicted origin again: a new transport is built, on the
      // NEW session.
      await call(intercepted);
      expect(node.sessions).toHaveLength(66);
      expect(node.built).toHaveLength(68);
      const rebuilt = interceptedOf(node);
      expect(rebuilt).toHaveLength(2);
      expect(rebuilt[1]?.options['sessionManager']).toBe(node.sessions[65]);
      expect(rebuilt[1]?.options['sessionManager']).not.toBe(node.sessions[0]);
      expect(listOf(rebuilt[1])).toEqual([a]);
    } finally {
      c.close();
    }
  });
});

describe('client interceptors — cache key identity', () => {
  it('returns the same client for the same interceptor functions', () => {
    const a = recording([]);
    const { clients: c } = clients();
    try {
      const one = c.client(BILLING, 'http://h:1', { interceptors: [a] });
      expect(c.client(BILLING, 'http://h:1', { interceptors: [a] })).toBe(one);
      // A different array holding the same function is the same client.
      expect(c.client(BILLING, 'http://h:1', { interceptors: [a, a] })).not.toBe(one);
    } finally {
      c.close();
    }
  });

  it('distinguishes clients that differ only in interceptors', () => {
    const a = recording([]);
    const b = recording([]);
    const { clients: c } = clients();
    try {
      const one = c.client(BILLING, 'http://h:1', { interceptors: [a] });
      const two = c.client(BILLING, 'http://h:1', { interceptors: [b] });
      const bare = c.client(BILLING, 'http://h:1');
      expect(one).not.toBe(two);
      expect(one).not.toBe(bare);
      expect(two).not.toBe(bare);
    } finally {
      c.close();
    }
  });

  it('distinguishes interceptor lists that differ in order', () => {
    const a = recording([]);
    const b = recording([]);
    const { clients: c } = clients();
    try {
      const ab = c.client(BILLING, 'http://h:1', { interceptors: [a, b] });
      const ba = c.client(BILLING, 'http://h:1', { interceptors: [b, a] });
      expect(ab).not.toBe(ba);
    } finally {
      c.close();
    }
  });

  it('separates a plugin-wide set from none', () => {
    const a = recording([]);
    const wide = [(): unknown => 'w'];
    const { clients: withWide } = clients({ clientInterceptors: wide });
    try {
      const withInterceptors = withWide.client(BILLING, 'http://h:1', { interceptors: [a] });
      const bare = withWide.client(BILLING, 'http://h:1');
      expect(withInterceptors).not.toBe(bare);
    } finally {
      withWide.close();
    }
  });

  it('honours a per-target interceptors entry and a per-call override', async () => {
    const targetDefault = [recording([])];
    const override = [recording([])];
    const { clients: c, node } = clients({
      targets: { 'http://h:1': { interceptors: targetDefault } },
    });
    try {
      await call(c.client(BILLING, 'http://h:1'));
      let built = interceptedOf(node);
      expect(built).toHaveLength(1);
      const passed = built[0]?.options['interceptors'] as readonly unknown[];
      expect(passed).toHaveLength(2);
      expect(passed[0]).toBe(targetDefault[0]);
      // A per-call value overrides the per-target entry: another client and
      // another transport, never the target default's.
      await call(c.client(BILLING, 'http://h:1', { interceptors: override }));
      built = interceptedOf(node);
      expect(built).toHaveLength(2);
      expect(listOf(built[1])).toEqual(override);
    } finally {
      c.close();
    }
  });
});

describe('client interceptors — traceparent', () => {
  it('is on the call headers before any interceptor runs', async () => {
    const seen: SeenRequest[] = [];
    const { clients: c } = clients({
      telemetry: () =>
        ({
          activeSpanContext: () => ({
            traceId: '1234567890abcdef1234567890abcdef',
            spanId: '1234567890abcdef',
            traceFlags: '01',
          }),
        }) as unknown as ITelemetryService,
    });
    try {
      const client = c.client(BILLING, 'http://h:1', { interceptors: [recording(seen)] });
      await call(client);
      expect(seen).toHaveLength(1);
      expect(new Headers(seen[0]?.header).get('traceparent')).toBe(
        '00-1234567890abcdef1234567890abcdef-1234567890abcdef-01',
      );
    } finally {
      c.close();
    }
  });

  it('does not overwrite a traceparent the caller already set', async () => {
    const seen: SeenRequest[] = [];
    const caller = '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-aaaaaaaaaaaaaaaa-01';
    const { clients: c } = clients({
      telemetry: () =>
        ({
          activeSpanContext: () => ({
            traceId: '1234567890abcdef1234567890abcdef',
            spanId: '1234567890abcdef',
          }),
        }) as unknown as ITelemetryService,
    });
    try {
      const client = c.client(BILLING, 'http://h:1', { interceptors: [recording(seen)] });
      await call(client, { traceparent: caller });
      expect(new Headers(seen[0]?.header).get('traceparent')).toBe(caller);
    } finally {
      c.close();
    }
  });
});

describe('client interceptors — validation', () => {
  it.each([
    [
      'a non-array plugin-wide option',
      'nope',
      'GrpcPlugin: clientInterceptors must be an array of interceptor functions, received "nope"',
    ],
    [
      'a non-function plugin-wide element',
      [(): unknown => 'ok', 42],
      'GrpcPlugin: clientInterceptors[1] must be a function, received number',
    ],
  ])('refuses %s at the plugin factory', (_kind, value, message) => {
    expect(() =>
      GrpcPlugin({ clientInterceptors: value as unknown as readonly unknown[] }),
    ).toThrow(message);
  });

  it('refuses a non-array interceptors option on a client', () => {
    const { clients: c } = clients();
    try {
      expect(() =>
        c.client(BILLING, 'http://h:1', { interceptors: 'nope' as unknown as readonly unknown[] }),
      ).toThrow(
        'grpc client: interceptors must be an array of interceptor functions, received "nope"',
      );
    } finally {
      c.close();
    }
  });

  it('refuses a non-function element, naming its index', () => {
    const { clients: c } = clients();
    try {
      expect(() =>
        c.client(BILLING, 'http://h:1', {
          interceptors: [(): unknown => 'ok', null],
        }),
      ).toThrow('grpc client: interceptors[1] must be a function, received object');
    } finally {
      c.close();
    }
  });

  it('refuses a bad interceptors entry on a per-target client default', () => {
    expect(() => GrpcPlugin({ clients: { billing: { interceptors: [42] } } })).toThrow(
      'GrpcPlugin: clients["billing"]: interceptors[0] must be a function, received number',
    );
  });

  it('refuses a bad plugin-wide interceptor list when the clients are built', () => {
    expect(() => clients({ clientInterceptors: [7] })).toThrow(
      'grpc client: clientInterceptors[0] must be a function, received number',
    );
  });
});

describe('client interceptors — a real transport', () => {
  // The real transports need `@connectrpc/connect-node`, which only Node has.
  const describeNode = describe.skipIf(typeof Deno !== 'undefined');
  describeNode('an interceptor header reaches the server handler', () => {
    it('adds a header the server handler reads back', async () => {
      const { createApplication } = await import('@setu-ts/kernel');
      const { RuntimePlugin } = await import('@setu-ts/runtime');
      const { loadConnectModule } = await import('../../src/transports/connect-loader.ts');
      const { grpcClient } = await import('../../src/client/grpc-client-helper.ts');
      const { ECHO_DESCRIPTOR_BASE64 } = await import('../fixtures/echo-descriptors.ts');
      const { unusedPort } = await import('../../../../test/node-helpers.ts');

      const runtime = await loadConnectModule();
      const registry = runtime.reviveDescriptorSet(ECHO_DESCRIPTOR_BASE64);
      const echo = runtime.getService(registry, 'example.EchoService') as Parameters<
        typeof grpcClient
      >[1];
      const app = createApplication({
        plugins: [
          RuntimePlugin({ http2: true }),
          GrpcPlugin({
            basePath: '/grpc',
            services: [
              {
                definition: echo,
                implementation: {
                  echo: (request: { message: string }, context: { requestHeader: Headers }) => ({
                    response:
                      request.message +
                      ' via ' +
                      String(context.requestHeader.get('x-must-carry') ?? 'missing'),
                  }),
                },
              },
            ],
          }),
        ],
      });
      const port = await unusedPort();
      await app.start({ port, hostname: '127.0.0.1' });
      try {
        const client = grpcClient(app.services, echo, `http://127.0.0.1:${port}`, {
          basePath: '/grpc',
          interceptors: [
            (next: Next) => (request: SeenRequest) => {
              request.header.set('x-must-carry', 'yes');
              return next(request);
            },
          ] satisfies GrpcClientOptions['interceptors'],
        });
        const typed = client as unknown as {
          echo: (request: { message: string }) => Promise<{ response: string }>;
        };
        await expect(typed.echo({ message: 'hi' })).resolves.toMatchObject({
          response: 'hi via yes',
        });
      } finally {
        await app.stop();
      }
    });
  });
});
