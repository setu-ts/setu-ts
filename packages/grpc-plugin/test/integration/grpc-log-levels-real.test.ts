/**
 * What a handler that a client cut off leaves in the log, over real HTTP/2:
 * a client that aborts or whose deadline passes is the caller's doing, a fault
 * of the handler's own is not, also after the client has left.
 *
 * @module
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createClient } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { createGrpcTransport } from '@connectrpc/connect-node';
import type { GrpcServiceDefinition, ILogger, IPlugin } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import type { IKernelApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';

import { GrpcPlugin } from '../../src/plugin/grpc-plugin.ts';
import { loadConnectModule } from '../../src/transports/connect-loader.ts';
import { ECHO_DESCRIPTOR_BASE64 } from '../fixtures/echo-descriptors.ts';
import { unusedPort } from '../../../../test/node-helpers.ts';

const describeNode = describe.skipIf(typeof Deno !== 'undefined');

interface Line {
  readonly level: 'warn' | 'error';
  readonly message: string;
  readonly metadata: Readonly<Record<string, unknown>>;
}

const apps: IKernelApplication[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
});

/** A logger plugin that keeps every `warn` and `error` line. */
function capturing(lines: Line[]): IPlugin {
  const keep =
    (level: Line['level']): ILogger['warn'] =>
    (message, metadata) => {
      lines.push({ level, message, metadata: metadata ?? {} });
    };
  const logger: ILogger = {
    level: 'debug',
    fatal: keep('error'),
    error: keep('error'),
    warn: keep('warn'),
    info: () => {},
    debug: () => {},
    trace: () => {},
    child: () => logger,
  };
  return {
    name: 'capturing-logger',
    version: '1.0.0',
    provides: [CAPABILITIES.LOGGER],
    register: (ctx) => {
      ctx.services.register(CAPABILITIES.LOGGER, logger);
    },
  };
}

type Kind = 'unary' | 'streaming';

/**
 * Cuts one call off and returns what was logged about it.
 *
 * @param kind - The procedure's kind
 * @param cut - How the client leaves
 * @param fail - Ends the handler once its signal has fired
 */
async function cutOff(
  kind: Kind,
  cut: 'abort' | 'deadline',
  fail: (signal: AbortSignal) => unknown,
): Promise<Line[]> {
  const lines: Line[] = [];
  const runtime = await loadConnectModule();
  const registry = runtime.reviveDescriptorSet(ECHO_DESCRIPTOR_BASE64);
  const echo = runtime.getService(registry, 'example.EchoService') as GrpcServiceDefinition;
  const stream = runtime.getService(registry, 'example.StreamService') as GrpcServiceDefinition;
  let begun = (): void => {};
  const started = new Promise<void>((resolve) => (begun = resolve));
  let done = (): void => {};
  const finished = new Promise<void>((resolve) => (done = resolve));
  const work = async (signal: AbortSignal): Promise<never> => {
    begun();
    if (!signal.aborted) {
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
    }
    setTimeout(done, 50);
    throw fail(signal);
  };
  const app = createApplication({
    plugins: [
      capturing(lines),
      RuntimePlugin({ http2: true }),
      GrpcPlugin({
        services: [
          {
            definition: echo,
            implementation: {
              echo: (_request: unknown, context: { signal: AbortSignal }) => work(context.signal),
            },
          },
          {
            definition: stream,
            implementation: {
              serverStream: async function* (_request: unknown, context: { signal: AbortSignal }) {
                yield { message: 'first' };
                await work(context.signal);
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

  const transport = createGrpcTransport({ baseUrl: `http://127.0.0.1:${port}` });
  const controller = new AbortController();
  const options = cut === 'abort' ? { signal: controller.signal } : { timeoutMs: 150 };
  const call =
    kind === 'unary'
      ? (
          createClient(echo as never, transport) as Client<never> as unknown as {
            echo(request: object, options: object): Promise<unknown>;
          }
        ).echo({ message: 'x' }, options)
      : (async () => {
          const client = createClient(stream as never, transport) as unknown as {
            serverStream(request: object, options: object): AsyncIterable<unknown>;
          };
          for await (const _message of client.serverStream({ prefix: 'x' }, options)) {
            // Reads until the call is cut.
          }
        })();
  const outcome = call.then(
    () => 'answered',
    () => 'failed',
  );
  await started;
  if (cut === 'abort') controller.abort();
  expect(await outcome).toBe('failed');
  await finished;
  // The start names the methods this service leaves out; that is another line.
  return lines.filter(({ message }) => message === 'gRPC handler failed');
}

/** An `AbortError` with a message and, for the platform's own, a code. */
function abortError(message: string, code?: string): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return code === undefined ? error : Object.assign(error, { code });
}

describeNode('the log of a call its client ended', () => {
  for (const kind of ['unary', 'streaming'] as const) {
    for (const cut of ['abort', 'deadline'] as const) {
      it(`${kind}, ${cut}: the cancellation is one warning`, async () => {
        const lines = await cutOff(kind, cut, (signal) => signal.reason);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatchObject({ level: 'warn', message: 'gRPC handler failed' });
        expect(lines[0]?.metadata).not.toHaveProperty('stack');
      });
    }

    it.each<[string, (signal: AbortSignal) => unknown]>([
      ['an error caused by it', (s) => new Error('query stopped', { cause: s.reason })],
      ['an AbortError with the reason as its text', (s) => abortError(String(s.reason))],
      ["the platform's AbortError", () => abortError('The operation was aborted', 'ABORT_ERR')],
      ["the web's AbortError", () => new DOMException('stopped', 'AbortError')],
    ])(`${kind}: %s is a warning`, async (_name, fail) => {
      const lines = await cutOff(kind, 'abort', fail);
      expect(lines.map((line) => line.level)).toEqual(['warn']);
    });

    it.each<[string, () => unknown]>([
      ['a TypeError', () => new TypeError('x is undefined')],
      [
        "the handler's own timeout",
        () => Object.assign(new Error('query timed out'), { name: 'TimeoutError' }),
      ],
      ["a library's AbortError", () => abortError('Command aborted due to connection close')],
    ])(`${kind}: %s after the client left is an error with its stack`, async (_name, fail) => {
      const lines = await cutOff(kind, 'abort', fail);
      expect(lines.map((line) => line.level)).toEqual(['error']);
      expect(lines[0]?.metadata).toHaveProperty('stack');
    });
  }
});
