/**
 * M139b §3.12 end to end: one kernel application serves gRPC under `/grpc` on
 * `RuntimePlugin({ http2: true })`; a second, registering
 * `GrpcPlugin({ serve: false })` and real static service discovery, calls it
 * through `grpcClient()` — unary and server streaming over Connect and native
 * gRPC, an unreachable instance ejected after one refused call, and calls after
 * the caller stops refused.
 *
 * @module
 */
import { createServer } from 'node:http';
import { constants, createServer as createHttp2Server } from 'node:http2';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { CAPABILITIES } from '@setu-ts/common';
import type { GrpcServiceDefinition, IServiceDiscovery } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { ServiceDiscoveryPlugin } from '@setu-ts/service-discovery-plugin';

import { grpcClient } from '../../src/client/grpc-client-helper.ts';
import { GrpcPlugin } from '../../src/plugin/grpc-plugin.ts';
import { loadConnectModule } from '../../src/transports/connect-loader.ts';
import { ECHO_DESCRIPTOR_BASE64 } from '../fixtures/echo-descriptors.ts';
import { unusedPort } from '../../../../test/node-helpers.ts';

const describeNode = describe.skipIf(typeof Deno !== 'undefined');

// Revived at run time, so the clients are driven through a narrow view.
interface EchoClient {
  echo(request: { message: string }): Promise<{ response: string }>;
}
interface StreamClient {
  serverStream(request: { prefix: string }): AsyncIterable<{ message: string }>;
}

/** The error a call rejects with; a call that answers fails the test. */
function failure(call: Promise<unknown>): Promise<ConnectError> {
  return call.then(
    () => {
      throw new Error('the call answered');
    },
    (error: unknown) => ConnectError.from(error),
  );
}

const apps: IKernelApplication[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

async function definitions(): Promise<{
  echo: GrpcServiceDefinition;
  stream: GrpcServiceDefinition;
}> {
  const runtime = await loadConnectModule();
  const registry = runtime.reviveDescriptorSet(ECHO_DESCRIPTOR_BASE64);
  return {
    echo: runtime.getService(registry, 'example.EchoService') as GrpcServiceDefinition,
    stream: runtime.getService(registry, 'example.StreamService') as GrpcServiceDefinition,
  };
}

/** What Node raises for a connection that a host refuses. */
function refused(): Error {
  return Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), {
    code: 'ECONNREFUSED',
    syscall: 'connect',
  });
}

/** The serving member: echo and a three-message stream, under `/grpc`, on h2c. */
async function startServer(seen: string[] = []): Promise<number> {
  const { echo, stream } = await definitions();
  const app = createApplication({
    plugins: [
      RuntimePlugin({ http2: true }),
      GrpcPlugin({
        basePath: '/grpc',
        services: [
          {
            definition: echo,
            implementation: {
              echo: (request: { message: string }, context: { requestHeader: Headers }) => {
                seen.push(request.message);
                return {
                  response: `echo: ${request.message} via ${context.requestHeader.get('content-type')}`,
                };
              },
              ping: () => ({}),
            },
          },
          {
            definition: stream,
            implementation: {
              serverStream: async function* (request: { prefix: string }) {
                for (let i = 0; i < 3; i++) yield { message: `${request.prefix}-${i}` };
              },
            },
          },
        ],
      }),
    ],
  });
  const port = await unusedPort();
  await app.start({ port, hostname: '127.0.0.1' });
  apps.push(app);
  return port;
}

/** The calling member: no gRPC mount, static discovery for `echo`. */
async function startCaller(instances: { id: string; port: number }[]): Promise<IKernelApplication> {
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      ServiceDiscoveryPlugin({
        provider: 'static',
        services: { echo: instances.map((i) => ({ ...i, host: '127.0.0.1' })) },
        ejection: {
          failureThreshold: 1,
          windowMs: 60_000,
          durationMs: 60_000,
          maxEjectionPercent: 100,
        },
      }),
      GrpcPlugin({ serve: false, clients: { echo: { basePath: '/grpc' } } }),
    ],
  });
  await app.start({ port: await unusedPort(), hostname: '127.0.0.1' });
  apps.push(app);
  return app;
}

describeNode('grpcClient — a member calling another through the plugin', () => {
  it('splits 100 successful unary calls across two discovered ports under round robin', async () => {
    const one = await startServer();
    const two = await startServer();
    const caller = await startCaller([
      { id: 'one', port: one },
      { id: 'two', port: two },
    ]);
    const discovery = caller.services.get<IServiceDiscovery>(CAPABILITIES.SERVICE_DISCOVERY);
    const counts = new Map<string, number>();
    const outcomes: string[] = [];
    const report = discovery.report.bind(discovery);
    discovery.report = (instance, outcome) => {
      outcomes.push(outcome);
      counts.set(instance.id, (counts.get(instance.id) ?? 0) + 1);
      report(instance, outcome);
    };
    const { echo } = await definitions();
    const client = grpcClient(caller.services, echo as never, 'echo') as unknown as EchoClient;
    for (let n = 0; n < 100; n++)
      expect((await client.echo({ message: 'balanced' })).response).toContain('echo: balanced');
    expect(outcomes).toEqual(Array.from({ length: 100 }, () => 'success'));
    expect(counts.size).toBe(2);
    for (const count of counts.values()) {
      expect(count).toBeGreaterThanOrEqual(40);
      expect(count).toBeLessThanOrEqual(60);
    }
  });
  it('calls unary and streaming procedures over Connect and native gRPC', async () => {
    const port = await startServer();
    const caller = await startCaller([{ id: 'live', port }]);
    const { echo, stream } = await definitions();

    const connect = grpcClient(caller.services, echo as never, 'echo') as unknown as EchoClient;
    expect((await connect.echo({ message: 'hi' })).response).toBe('echo: hi via application/proto');

    const native = grpcClient(caller.services, echo as never, 'echo', {
      protocol: 'grpc',
    }) as unknown as EchoClient;
    expect((await native.echo({ message: 'hi' })).response).toBe(
      'echo: hi via application/grpc+proto',
    );

    const streaming = grpcClient(
      caller.services,
      stream as never,
      'echo',
    ) as unknown as StreamClient;
    const messages: string[] = [];
    for await (const m of streaming.serverStream({ prefix: 's' })) messages.push(m.message);
    expect(messages).toEqual(['s-0', 's-1', 's-2']);

    // The same arguments give the same client.
    expect(grpcClient(caller.services, echo as never, 'echo')).toBe(connect);
  });

  it('ejects an instance that refuses connections after one failed call', async () => {
    const port = await startServer();
    // Claimed for this test and never bound, so it refuses every connection.
    const dead = await unusedPort();
    const caller = await startCaller([
      { id: 'dead', port: dead },
      { id: 'live', port },
    ]);
    const { echo } = await definitions();
    const client = grpcClient(caller.services, echo as never, 'echo') as unknown as EchoClient;
    // The call that picks the dead instance is sent again on the live one.
    for (let i = 0; i < 6; i++) await client.echo({ message: String(i) });
    const discovery = caller.services.get<IServiceDiscovery>(CAPABILITIES.SERVICE_DISCOVERY);
    expect((await discovery.pick('echo'))?.id).toBe('live');
  });

  it('sends a unary call again on another instance when no connection was made', async () => {
    const seen: string[] = [];
    const port = await startServer(seen);
    const caller = await startCaller([
      { id: 'dead', port: await unusedPort() },
      { id: 'live', port },
    ]);
    const discovery = caller.services.get<IServiceDiscovery>(CAPABILITIES.SERVICE_DISCOVERY);
    const reports: string[] = [];
    const report = discovery.report.bind(discovery);
    discovery.report = (instance, outcome) => {
      reports.push(`${instance.id} ${outcome}`);
      report(instance, outcome);
    };
    const { echo } = await definitions();
    const client = grpcClient(caller.services, echo as never, 'echo') as unknown as EchoClient;
    for (let i = 0; i < 4; i++) {
      expect((await client.echo({ message: `m${i}` })).response).toContain(`echo: m${i}`);
    }
    expect(seen).toEqual(['m0', 'm1', 'm2', 'm3']);
    expect(reports.filter((entry) => entry === 'dead failure')).toHaveLength(1);
  });

  it.each([
    ['one address', '127.0.0.1', '2'],
    ['one address over HTTP/1.1', '127.0.0.1', '1.1'],
    ['a name', 'localhost', '2'],
    ['a name that does not resolve', 'no-such-host.invalid', '2'],
  ] as const)('names the target when it cannot connect to %s', async (_name, host, httpVersion) => {
    const caller = await startCaller([]);
    const { echo } = await definitions();
    const origin = `http://${host}:${await unusedPort()}`;
    const client = grpcClient(caller.services, echo as never, `${origin}/private`, {
      httpVersion,
    }) as unknown as EchoClient;
    const error = await failure(client.echo({ message: 'x' }));
    expect([Code[error.code], error.rawMessage]).toEqual([
      'Unavailable',
      `could not connect to "${origin}"`,
    ]);
    expect(error.cause).toBeInstanceOf(Error);
  });

  describe('with interceptors', () => {
    type Next = (request: unknown) => Promise<unknown>;
    type Interceptor = (next: Next) => Next;

    /** Calls a dead instance and a live one, round robin, through `interceptor`. */
    async function attempts(interceptor: Interceptor, order: 'dead first' | 'live only') {
      const seen: string[] = [];
      const port = await startServer(seen);
      const dead = { id: 'dead', port: await unusedPort() };
      const caller = await startCaller(
        order === 'live only' ? [{ id: 'live', port }] : [dead, { id: 'live', port }],
      );
      const { echo } = await definitions();
      let runs = 0;
      const counted: Interceptor = (next) => {
        const inner = interceptor(next);
        return (request) => {
          runs++;
          return inner(request);
        };
      };
      const client = grpcClient(caller.services, echo as never, 'echo', {
        interceptors: [counted],
      }) as unknown as EchoClient;
      return { client, seen, runs: () => runs };
    }

    it('runs them again for the second attempt', async () => {
      const { client, seen, runs } = await attempts((next) => (r) => next(r), 'dead first');
      await client.echo({ message: 'a' });
      await client.echo({ message: 'b' });
      expect(seen).toEqual(['a', 'b']);
      expect(runs()).toBe(3);
    });

    it('sends nothing again when an interceptor cannot connect after the reply', async () => {
      const { client, seen, runs } = await attempts(
        (next) => async (request) => {
          await next(request);
          throw refused();
        },
        'live only',
      );
      const error = await failure(client.echo({ message: 'a' }));
      expect(error.rawMessage).not.toContain('could not connect to "echo"');
      expect(seen).toEqual(['a']);
      expect(runs()).toBe(1);
    });

    it('sends nothing again while another call of the attempt has reached a server', async () => {
      const seen: string[] = [];
      const port = await startServer(seen);
      // Takes one request, then stops listening and never answers.
      let stopped = (): void => {};
      const received = new Promise<void>((resolve) => (stopped = resolve));
      const stopping = createServer((request) => {
        request.resume();
        stopping.close();
        stopped();
      });
      await new Promise<void>((resolve) => stopping.listen(0, '127.0.0.1', resolve));
      const caller = await startCaller([
        { id: 'stopping', port: (stopping.address() as AddressInfo).port },
        { id: 'live', port },
      ]);
      const { echo } = await definitions();
      let runs = 0;
      // Hedges: a second call once the first is under way, and the first to settle wins.
      const hedge: Interceptor = (next) => async (request) => {
        runs++;
        const first = next(request);
        first.catch(() => {});
        await received;
        return Promise.race([first, next(request)]);
      };
      const client = grpcClient(caller.services, echo as never, 'echo', {
        httpVersion: '1.1',
        interceptors: [hedge],
      }) as unknown as EchoClient;
      const error = await failure(client.echo({ message: 'pay' }));
      stopping.closeAllConnections();
      expect(Code[error.code]).toBe('Unavailable');
      expect(seen).toEqual([]);
      expect(runs).toBe(1);
    });

    it('keeps the answer of an interceptor that calls a fallback', async () => {
      const { client, seen, runs } = await attempts(
        (next) => (request) =>
          next(request).catch(() => Promise.reject(new Error('fallback failed'))),
        'dead first',
      );
      const outcomes = await Promise.allSettled([client.echo({ message: 'a' })]);
      const second = await Promise.allSettled([client.echo({ message: 'b' })]);
      const rejected = [...outcomes, ...second].filter((o) => o.status === 'rejected');
      expect(rejected).toHaveLength(1);
      expect(String((rejected[0] as PromiseRejectedResult).reason)).toContain('fallback failed');
      expect(seen).toHaveLength(1);
      expect(runs()).toBe(2);
    });

    it('keeps an own error whose cause is the refused connection', async () => {
      const { client, seen, runs } = await attempts(
        (next) => (request) =>
          next(request).catch((cause: unknown) =>
            Promise.reject(new ConnectError('billing is off', Code.Unavailable, {}, [], cause)),
          ),
        'dead first',
      );
      const results = [
        await Promise.allSettled([client.echo({ message: 'a' })]),
        await Promise.allSettled([client.echo({ message: 'b' })]),
      ].flat();
      const rejected = results.filter((o) => o.status === 'rejected');
      expect(rejected).toHaveLength(1);
      expect(String((rejected[0] as PromiseRejectedResult).reason)).toContain('billing is off');
      expect(seen).toHaveLength(1);
      expect(runs()).toBe(2);
    });

    describe('when a server refuses a call before processing it', () => {
      const reply = Buffer.from([0x0a, 2, 0x6f, 0x6b]); // EchoResponse { response: "ok" }
      const servers: { close(): unknown }[] = [];
      const open = new Set<{ destroy(): unknown }>();
      afterEach(() => {
        for (const connection of open) connection.destroy();
        open.clear();
        for (const server of servers.splice(0)) server.close();
      });

      /**
       * A server that runs its first `runs` calls and refuses every later one:
       * with `REFUSED_STREAM` over HTTP/2, with the marked 503 over HTTP/1.1.
       * With `onRun`, it tells that it runs a call and never answers it.
       */
      async function refusing(
        id: string,
        version: '1.1' | '2',
        runs: number,
        log: string[],
        onRun?: () => void,
      ): Promise<{ id: string; port: number }> {
        let calls = 0;
        const refuses = (): boolean => {
          const refused = ++calls > runs;
          log.push(`${id} ${refused ? 'refused' : 'ran'}`);
          return refused;
        };
        const server =
          version === '2'
            ? createHttp2Server().on('stream', (stream) => {
                stream.on('error', () => {});
                stream.resume();
                if (refuses()) stream.close(constants.NGHTTP2_REFUSED_STREAM);
                else if (onRun !== undefined) onRun();
                else {
                  stream.respond({ ':status': 200, 'content-type': 'application/proto' });
                  stream.end(reply);
                }
              })
            : createServer((request, response) => {
                request.resume();
                if (refuses()) {
                  response.writeHead(503, {
                    'content-type': 'application/json',
                    'x-setu-unprocessed': 'shutdown',
                  });
                  response.end('{"code":"unavailable","message":"stopping"}');
                } else if (onRun !== undefined) onRun();
                else {
                  response.writeHead(200, { 'content-type': 'application/proto' });
                  response.end(reply);
                }
              });
        server.on('connection', (socket: { destroy(): unknown }) => open.add(socket));
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
        servers.push(server);
        return { id, port: (server.address() as AddressInfo).port };
      }

      /** Calls once through `interceptor`, on `a` and then `b`. */
      async function call(
        version: '1.1' | '2',
        instances: { id: string; port: number }[],
        interceptor: Interceptor,
      ): Promise<PromiseSettledResult<{ response: string }>> {
        const caller = await startCaller(instances);
        const { echo } = await definitions();
        const client = grpcClient(caller.services, echo as never, 'echo', {
          httpVersion: version,
          interceptors: [interceptor],
        }) as unknown as EchoClient;
        const [result] = await Promise.allSettled([client.echo({ message: 'pay' })]);
        return result;
      }
      const rejection = (result: PromiseSettledResult<unknown>): ConnectError => {
        expect(result.status).toBe('rejected');
        return ConnectError.from((result as PromiseRejectedResult).reason);
      };

      const twice: Interceptor = (next) => async (request) => {
        await next(request);
        return next(request);
      };
      const again: Interceptor = (next) => (request) => next(request).catch(() => next(request));

      describe.each(['1.1', '2'] as const)('over HTTP/%s', (version) => {
        it('sends nothing again after an earlier call of the attempt ran', async () => {
          const log: string[] = [];
          const a = await refusing('a', version, 1, log);
          const b = await refusing('b', version, 9, log);
          const error = rejection(await call(version, [a, b], twice));
          expect(Code[error.code]).toBe('Unavailable');
          expect(log).toEqual(['a ran', 'a refused']);
        });

        it('sends nothing again while an overlapping call of the attempt runs', async () => {
          const log: string[] = [];
          let started = (): void => {};
          const running = new Promise<void>((resolve) => (started = resolve));
          const a = await refusing('a', version, 1, log, () => started());
          const b = await refusing('b', version, 9, log);
          const hedge: Interceptor = (next) => async (request) => {
            const first = next(request);
            first.catch(() => {});
            await running;
            return Promise.race([first, next(request)]);
          };
          const error = rejection(await call(version, [a, b], hedge));
          expect(Code[error.code]).toBe('Unavailable');
          expect(log).toEqual(['a ran', 'a refused']);
        });

        it.each([
          ['its only call', (next: Next) => next, ['a refused', 'b ran']],
          ['every call', again, ['a refused', 'a refused', 'b ran']],
        ])('sends the attempt again when %s was refused', async (_name, interceptor, expected) => {
          const log: string[] = [];
          const a = await refusing('a', version, 0, log);
          const b = await refusing('b', version, 9, log);
          const result = await call(version, [a, b], interceptor);
          expect(result).toMatchObject({ status: 'fulfilled', value: { response: 'ok' } });
          expect(log).toEqual(expected);
        });

        it('sends the attempt once more only, and names the second refusal', async () => {
          const log: string[] = [];
          const a = await refusing('a', version, 0, log);
          const b = await refusing('b', version, 0, log);
          const error = rejection(await call(version, [a, b], (next) => next));
          expect(Code[error.code]).toBe('Unavailable');
          expect(log).toEqual(['a refused', 'b refused']);
        });

        it('does not send a call an interceptor starts after the attempt was given up', async () => {
          const log: string[] = [];
          const a = await refusing('a', version, 0, log);
          const b = await refusing('b', version, 9, log);
          const late: Promise<unknown>[] = [];
          let resent = (): void => {};
          const second = new Promise<void>((resolve) => (resent = resolve));
          let attempts = 0;
          const hedge: Interceptor = (next) => (request) => {
            if (++attempts === 2) {
              resent();
              return next(request);
            }
            // A backup with its own deadline, which the end of the attempt does not abort.
            const signal = AbortSignal.timeout(5000);
            const backup = second.then(() => next({ ...(request as object), signal }));
            late.push(backup.catch((error: unknown) => ConnectError.from(error).code));
            return Promise.race([next(request), backup]);
          };
          const result = await call(version, [a, b], hedge);
          expect(result).toMatchObject({ status: 'fulfilled', value: { response: 'ok' } });
          expect(await Promise.all(late)).toEqual([Code.Unavailable]);
          expect(log).toEqual(['a refused', 'b ran']);
        });

        it.each([
          ['a second attempt', false, 2, ['a refused', 'b refused', 'b refused']],
          ['a streaming call', true, 1, ['a refused', 'a refused']],
        ] as const)('still sends a late call of %s', async (_name, streaming, last, expected) => {
          const log: string[] = [];
          const a = await refusing('a', version, 0, log);
          const b = await refusing('b', version, 0, log);
          let over = (): void => {};
          const ended = new Promise<void>((resolve) => (over = resolve));
          const late: Promise<unknown>[] = [];
          let attempts = 0;
          const background: Interceptor = (next) => (request) => {
            if (++attempts === last) {
              // Its own deadline, which the end of the attempt does not abort.
              const signal = AbortSignal.timeout(5000);
              const call = ended.then(() => next({ ...(request as object), signal }));
              late.push(call.catch(() => {}));
            }
            return next(request);
          };
          if (streaming) {
            const caller = await startCaller([a, b]);
            const { stream } = await definitions();
            const client = grpcClient(caller.services, stream as never, 'echo', {
              httpVersion: version,
              interceptors: [background],
            }) as unknown as StreamClient;
            const read = async (): Promise<void> => {
              for await (const _message of client.serverStream({ prefix: 's' }));
            };
            await expect(read()).rejects.toMatchObject({ code: Code.Unavailable });
          } else {
            rejection(await call(version, [a, b], background));
          }
          over();
          await Promise.all(late);
          expect(late).toHaveLength(1);
          expect(log).toEqual(expected);
        });

        it("keeps an interceptor's own error whose cause is the refusal", async () => {
          const log: string[] = [];
          const a = await refusing('a', version, 0, log);
          const b = await refusing('b', version, 9, log);
          const own: Interceptor = (next) => (request) =>
            next(request).catch((cause: unknown) =>
              Promise.reject(
                // With the refusal's own metadata, so over HTTP/1.1 the marker is on it too.
                new ConnectError(
                  'no fallback',
                  Code.Unavailable,
                  (cause as ConnectError).metadata,
                  [],
                  cause,
                ),
              ),
            );
          const error = rejection(await call(version, [a, b], own));
          expect([Code[error.code], error.rawMessage]).toEqual(['Unavailable', 'no fallback']);
          expect(log).toEqual(['a refused']);
        });
      });

      it('names the target when one call ran and the next could not connect', async () => {
        const log: string[] = [];
        const b = await refusing('b', '1.1', 9, log);
        const stopping = createServer((request, response) => {
          request.resume();
          log.push('a ran');
          stopping.close();
          response.writeHead(200, { 'content-type': 'application/proto', connection: 'close' });
          response.end(reply);
        });
        await new Promise<void>((resolve) => stopping.listen(0, '127.0.0.1', resolve));
        const a = { id: 'a', port: (stopping.address() as AddressInfo).port };
        const error = rejection(await call('1.1', [a, b], twice));
        expect([Code[error.code], error.rawMessage]).toEqual([
          'Unavailable',
          'could not connect to "echo"',
        ]);
        expect(log).toEqual(['a ran']);
      });

      it('sends again an attempt whose calls were refused and then not connected', async () => {
        const log: string[] = [];
        const b = await refusing('b', '1.1', 9, log);
        const stopping = createServer((request, response) => {
          request.resume();
          log.push('a refused');
          stopping.close();
          response.writeHead(503, {
            'content-type': 'application/json',
            'x-setu-unprocessed': 'shutdown',
            connection: 'close',
          });
          response.end('{"code":"unavailable","message":"stopping"}');
        });
        await new Promise<void>((resolve) => stopping.listen(0, '127.0.0.1', resolve));
        const a = { id: 'a', port: (stopping.address() as AddressInfo).port };
        const result = await call('1.1', [a, b], again);
        expect(result).toMatchObject({ status: 'fulfilled', value: { response: 'ok' } });
        expect(log).toEqual(['a refused', 'b ran']);
      });
    });
  });

  it('answers Unavailable when no instance is known, and after the caller stops', async () => {
    const caller = await startCaller([]);
    const { echo } = await definitions();
    const client = grpcClient(caller.services, echo as never, 'echo') as unknown as EchoClient;
    const none = await failure(client.echo({ message: 'x' }));
    expect([Code[none.code], none.rawMessage]).toEqual([
      'Unavailable',
      'no instance of "echo" is available',
    ]);

    const port = await startServer();
    const url = grpcClient(
      caller.services,
      echo as never,
      `http://127.0.0.1:${port}/grpc`,
    ) as unknown as EchoClient;
    expect((await url.echo({ message: 'direct' })).response).toBe(
      'echo: direct via application/proto',
    );
    await caller.stop();
    apps.splice(apps.indexOf(caller), 1);
    const closed = await failure(url.echo({ message: 'x' }));
    expect([Code[closed.code], closed.rawMessage]).toEqual([
      'Unavailable',
      'the gRPC client is closed',
    ]);
  });
});
