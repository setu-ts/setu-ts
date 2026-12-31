/**
 * What a gRPC caller and a gRPC handler can rely on, over real sockets with the
 * real Connect packages: the code of an error, the user and the tenant in a
 * handler, middleware on a service, compressed and too-large requests, and the
 * health service beside a base path.
 */
import { Buffer } from 'node:buffer';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { Code, ConnectError, createClient } from '@connectrpc/connect';
import {
  compressionGzip,
  createConnectTransport,
  createGrpcTransport,
} from '@connectrpc/connect-node';
import { CAPABILITIES, DuplicateKeyError, respondWithError } from '@setu-ts/common';
import type { GrpcServiceDefinition, MiddlewareFunction } from '@setu-ts/common';
import { errorHandler, HttpError, notFound, unauthorized } from '@setu-ts/exceptions';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { GrpcPlugin, GrpcService, grpcClient, grpcRequestContext } from '../../src/index.ts';
import type { GrpcPluginOptions } from '../../src/index.ts';
import { loadConnectModule } from '../../src/transports/connect-loader.ts';
import { EmbeddedDescriptors } from '../../src/descriptors/embedded-descriptors.ts';
import { ECHO_DESCRIPTOR_BASE64 } from '../fixtures/echo-descriptors.ts';
import { unusedPort } from '../../../../test/node-helpers.ts';

const describeNode = describe.skipIf(typeof Deno !== 'undefined');
const runtime = await loadConnectModule();
const registry = runtime.reviveDescriptorSet(ECHO_DESCRIPTOR_BASE64);
const echo = runtime.getService(registry, 'example.EchoService') as GrpcServiceDefinition;
const stream = runtime.getService(registry, 'example.StreamService') as GrpcServiceDefinition;

const apps: IKernelApplication[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

type Call = Parameters<typeof grpcRequestContext>[0];

async function serve(
  grpc: GrpcPluginOptions,
  middleware: MiddlewareFunction[] = [],
  maxBodyBytes?: number,
): Promise<{ app: IKernelApplication; url: string }> {
  const app = createApplication({
    plugins: [
      RuntimePlugin({ http2: true, ...(maxBodyBytes === undefined ? {} : { maxBodyBytes }) }),
      GrpcPlugin(grpc),
    ],
  });
  for (const one of middleware) app.middleware.add(one);
  const port = await unusedPort();
  await app.start({ port, hostname: '127.0.0.1' });
  apps.push(app);
  return { app, url: `http://127.0.0.1:${port}` };
}

interface Echo {
  echo(request: { message: string }): Promise<{ response: string }>;
}
interface Streams {
  serverStream(request: { prefix: string }): AsyncIterable<{ message: string }>;
}
const TRANSPORTS = {
  connect: (options: object) =>
    createConnectTransport({ httpVersion: '2', baseUrl: '', ...options }),
  grpc: (options: object) => createGrpcTransport({ baseUrl: '', ...options }),
};
type Protocol = keyof typeof TRANSPORTS;
const echoClient = (protocol: Protocol, baseUrl: string, options: object = {}): Echo =>
  createClient(echo as never, TRANSPORTS[protocol]({ baseUrl, ...options })) as unknown as Echo;
const streamClient = (protocol: Protocol, baseUrl: string): Streams =>
  createClient(stream as never, TRANSPORTS[protocol]({ baseUrl })) as unknown as Streams;

const failure = (call: Promise<unknown>): Promise<ConnectError> =>
  call.then(
    () => Promise.reject(new Error('the call answered')),
    (error: unknown) => ConnectError.from(error),
  );
async function collect(source: AsyncIterable<{ message: string }>): Promise<string[]> {
  const out: string[] = [];
  for await (const { message } of source) out.push(message);
  return out;
}

describeNode('the code of an error a handler throws', () => {
  const hidden = 'db.internal:5432';
  const cases: [string, unknown, Code, string][] = [
    ['not found', notFound('No such order'), Code.NotFound, 'No such order'],
    ['unauthorized', unauthorized('Sign in'), Code.Unauthenticated, 'Sign in'],
    ['forbidden', new HttpError(403, 'No'), Code.PermissionDenied, 'No'],
    ['bad request', new HttpError(400, 'Bad'), Code.InvalidArgument, 'Bad'],
    ['teapot', new HttpError(418, 'Tea'), Code.InvalidArgument, 'Tea'],
    ['conflict', new HttpError(409, 'Stale'), Code.Aborted, 'Stale'],
    ['duplicate', new DuplicateKeyError('orders'), Code.AlreadyExists, ''],
    ['too many', new HttpError(429, 'Slow down'), Code.ResourceExhausted, 'Slow down'],
    ['unavailable', new HttpError(503, hidden), Code.Unavailable, 'the service is unavailable'],
    ['too slow', new HttpError(504, hidden), Code.DeadlineExceeded, 'the call took too long'],
    ['a fault', new HttpError(500, hidden), Code.Internal, 'internal error'],
    ['any error', new Error(hidden), Code.Internal, 'internal error'],
    ['a Connect error', new ConnectError('spent', Code.OutOfRange), Code.OutOfRange, 'spent'],
  ];

  for (const protocol of ['connect', 'grpc'] as const) {
    it(`matches its status, over ${protocol}`, async () => {
      let thrown: unknown;
      const { url } = await serve({
        services: [
          {
            definition: echo,
            implementation: {
              echo: () => {
                throw thrown;
              },
            },
          },
          {
            definition: stream,
            implementation: {
              async *serverStream() {
                yield { message: 'one' };
                throw thrown;
              },
            },
          },
        ],
      });
      for (const [name, error, code, text] of cases) {
        thrown = error;
        const single = await failure(echoClient(protocol, url).echo({ message: 'x' }));
        expect(Code[single.code], name).toBe(Code[code]);
        if (text !== '') expect(single.rawMessage, name).toBe(text);
        expect(single.message, name).not.toContain(hidden);
        const streamed = await failure(
          collect(streamClient(protocol, url).serverStream({ prefix: 'x' })),
        );
        expect(Code[streamed.code], name).toBe(Code[code]);
      }
    });
  }
});

describeNode('the request behind a call', () => {
  const identify: MiddlewareFunction = async (ctx, next) => {
    const user = ctx.request.headers.get('x-user');
    if (user !== null) ctx.request.user = { id: user } as never;
    await next();
  };
  const signedIn: MiddlewareFunction = async (ctx, next) => {
    if (ctx.request.user === undefined) {
      respondWithError(ctx, { status: 401, title: 'Unauthorized', detail: 'no' });
      return;
    }
    await next();
  };
  const services: NonNullable<GrpcPluginOptions['services']> = [
    {
      definition: echo,
      implementation: new (class {
        readonly greeting = 'hello';
        echo(_request: unknown, call: Call) {
          return { response: `${this.greeting} ${grpcRequestContext(call)?.request.user?.id}` };
        }
      })(),
      middleware: [signedIn],
    },
    {
      definition: stream,
      implementation: {
        async *serverStream(_request: unknown, call: Call) {
          yield { message: String(grpcRequestContext(call)?.request.user?.id) };
        },
      },
      middleware: [signedIn],
    },
  ];

  for (const protocol of ['connect', 'grpc'] as const) {
    it(`gives the handler the user, and a guard refuses without one, over ${protocol}`, async () => {
      const { url } = await serve({ services }, [identify]);
      const as = (user: string) => ({
        interceptors: [
          (next: (request: { header: Headers }) => unknown) => (request: { header: Headers }) => {
            request.header.set('x-user', user);
            return next(request);
          },
        ],
      });
      expect(await echoClient(protocol, url, as('ada')).echo({ message: '' })).toMatchObject({
        response: 'hello ada',
      });
      const refused = await failure(echoClient(protocol, url).echo({ message: '' }));
      expect(Code[refused.code]).toBe('Unauthenticated');
      const streamed = await failure(
        collect(streamClient(protocol, url).serverStream({ prefix: '' })),
      );
      expect(Code[streamed.code]).toBe('Unauthenticated');
      const streams = createClient(
        stream as never,
        TRANSPORTS[protocol]({ baseUrl: url, ...as('ada') }),
      ) as unknown as Streams;
      expect(await collect(streams.serverStream({ prefix: '' }))).toEqual(['ada']);
    });
  }

  it('refuses for each way a middleware can stop a call, and never runs the handler', async () => {
    let ran = 0;
    const stops: [MiddlewareFunction, string][] = [
      [(ctx) => void ctx.response.redirect('/login'), 'Unauthenticated'],
      [(ctx) => void ctx.response.status(429).text('later'), 'ResourceExhausted'],
      [() => {}, 'PermissionDenied'],
      [
        () => {
          throw new HttpError(403, 'not yours');
        },
        'PermissionDenied',
      ],
    ];
    for (const [stop, code] of stops) {
      const { url } = await serve({
        services: [
          {
            definition: echo,
            implementation: { echo: () => ({ response: String(++ran) }) },
            middleware: [stop],
          },
        ],
      });
      const refused = await failure(echoClient('connect', url).echo({ message: '' }));
      expect(Code[refused.code]).toBe(code);
    }
    expect(ran).toBe(0);
  });

  it('refuses a call made without a request when the service has middleware', async () => {
    const service = new GrpcService({
      connectRuntime: runtime,
      embeddedDescriptors: EmbeddedDescriptors,
      options: { services },
      healthService: undefined,
    });
    const answer = await service.handleRequest(
      new Request('http://x/example.EchoService/Echo', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),
    );
    expect(answer.status).toBe(500);
    expect(await answer.text()).not.toContain('hello');
  });

  it('refuses middleware that is not a list of functions', () => {
    for (const middleware of [null, 'requireAuth', [undefined]]) {
      expect(() =>
        GrpcPlugin({ services: [{ definition: echo, middleware: middleware as never }] }),
      ).toThrow(TypeError);
    }
  });
});

describeNode('the size and the encoding of a request', () => {
  const services = [
    {
      definition: echo,
      implementation: {
        echo: ({ message }: { message: string }) => ({ response: String(message.length) }),
      },
    },
  ];

  for (const protocol of ['connect', 'grpc'] as const) {
    it(`accepts gzip and answers uncompressed, over ${protocol}`, async () => {
      const { url } = await serve({ services });
      const client = echoClient(protocol, url, {
        sendCompression: compressionGzip,
        compressMinBytes: 1,
      });
      expect(await client.echo({ message: 'a'.repeat(5000) })).toMatchObject({ response: '5000' });
    });

    it(`answers ResourceExhausted for a request that is too large, over ${protocol}`, async () => {
      const { url } = await serve({ services, readMaxBytes: 100_000 }, [], 50_000);
      const plain = echoClient(protocol, url);
      const over = await failure(plain.echo({ message: 'a'.repeat(60_000) }));
      expect(Code[over.code]).toBe('ResourceExhausted');
      const packed = echoClient(protocol, url, { sendCompression: compressionGzip });
      const bomb = await failure(packed.echo({ message: 'a'.repeat(5_000_000) }));
      expect(Code[bomb.code]).toBe('ResourceExhausted');
      expect(await plain.echo({ message: 'ok' })).toMatchObject({ response: '2' });
    });
  }

  it('answers InvalidArgument for a body that is not gzip', async () => {
    const { url } = await serve({ services });
    const send = (body: Uint8Array) =>
      fetch(`${url}/example.EchoService/Echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
        body: body as BodyInit,
      });
    expect((await send(gzipSync('{"message":"abc"}'))).status).toBe(200);
    const broken = await send(Buffer.from('not gzip'));
    expect(broken.status).toBe(400);
    expect(await broken.json()).toMatchObject({ code: 'invalid_argument' });
  });
});

describeNode('what is served beside the services', () => {
  const post = (url: string) =>
    fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });

  it('has health at the root and under the base path, and nothing else at the root', async () => {
    const services = [{ definition: echo, implementation: { echo: () => ({ response: '' }) } }];
    const { url } = await serve({ basePath: '/grpc', services });
    for (const base of ['', '/grpc']) {
      const health = await post(`${url}${base}/grpc.health.v1.Health/Check`);
      expect(await health.json(), base).toMatchObject({ status: 'SERVING' });
    }
    expect((await post(`${url}/example.EchoService/Echo`)).status).toBe(404);
    expect((await post(`${url}/grpc/example.EchoService/Echo`)).status).toBe(200);
  });

  it('lists the services only when reflection is switched on', async () => {
    const path = '/grpc.reflection.v1.ServerReflection/ServerReflectionInfo';
    const status = async (options: GrpcPluginOptions) =>
      (await post(`${(await serve(options)).url}${path}`)).status;
    expect(await status({})).toBe(404);
    expect(await status({ reflection: true })).not.toBe(404);
  });
});

describeNode('a route that calls another service', () => {
  it('answers 503 when it is down and 504 when it is too slow', async () => {
    const { url } = await serve({
      services: [{ definition: echo, implementation: { echo: () => new Promise(() => {}) } }],
    });
    const { app } = await serve({ serve: false }, [errorHandler()]);
    const down = `http://127.0.0.1:${await unusedPort()}`;
    app.router.get('/:target', async (ctx) => {
      const target = ctx.params.target === 'down' ? down : url;
      const client = grpcClient(app.services, echo as never, target, { timeoutMs: 100 });
      return ctx.response.json(await (client as unknown as Echo).echo({ message: '' }));
    });
    for (const [path, status] of [
      ['/down', 503],
      ['/slow', 504],
    ] as const) {
      const answer = await app.inject({ method: 'GET', url: path });
      expect(answer.statusCode).toBe(status);
      expect(answer.body).not.toContain('127.0.0.1');
    }
    expect(app.services.has(CAPABILITIES.GRPC)).toBe(true);
  });
});
