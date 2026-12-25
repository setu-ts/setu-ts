/**
 * What a route without `onError` logs when something fails, driven through the
 * service's own upgrade router with a fake transport, so a test decides exactly
 * when a client leaves.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import type {
  IIngressBehavior,
  ILogger,
  IWebSocketConnection,
  IWebSocketService,
  WebSocketEventSink,
  WebSocketRouteOptions,
} from '@setu-ts/common';
import { CAPABILITIES, withHttpStatusHint } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { WebSocketPlugin } from '../../src/index.ts';
import { createFakeLogger, createFakeTransport, upgradeRequest } from '../fixtures/fake-runtime.ts';
import type { FakeLogger, FakeTransport, LoggedEntry } from '../fixtures/fake-runtime.ts';

type Handlers = Parameters<IWebSocketService['route']>[1];

interface Client {
  readonly sink: WebSocketEventSink;
  readonly transport: FakeTransport;
}

/** Runs `use` against one route at `/ws/work`, with a capturing logger. */
async function withRoute(
  handlers: Handlers,
  use: (connect: () => Promise<Client>, logger: FakeLogger) => Promise<void>,
  options: { behaviors?: readonly IIngressBehavior[]; logger?: ILogger | false } = {},
): Promise<void> {
  const logger = createFakeLogger();
  const registered = options.logger ?? logger;
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      ...(registered === false
        ? []
        : [
            {
              name: 'capturing-logger',
              version: '0.0.0',
              provides: [CAPABILITIES.LOGGER],
              register: (ctx: Parameters<ReturnType<typeof WebSocketPlugin>['register']>[0]) => {
                ctx.services.register<ILogger>(CAPABILITIES.LOGGER, registered);
              },
            },
          ]),
      WebSocketPlugin(options.behaviors === undefined ? {} : { behaviors: options.behaviors }),
    ],
  });
  await app.start({ port: 0 });
  try {
    const ws = app.services.get<IWebSocketService>(CAPABILITIES.WEBSOCKET);
    ws.route('/ws/work', handlers, {} satisfies WebSocketRouteOptions);
    await use(async () => {
      const decision = await ws.routeUpgrade?.(upgradeRequest('http://localhost/ws/work'));
      if (decision?.accept !== true) throw new Error('the upgrade was refused');
      const transport = createFakeTransport();
      decision.sink.onOpen(transport);
      return { sink: decision.sink, transport };
    }, logger);
  } finally {
    await app.stop();
  }
}

/** Lets every promise reaction of one frame run. */
const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

/** The lines this feature writes. */
const failures = (logger: FakeLogger): LoggedEntry[] =>
  logger.entries.filter((entry) =>
    [
      'websocket: handler failed',
      'websocket: socket error',
      'websocket: the client left before a handler finished',
    ].includes(entry.message),
  );

const frame = (event: string, id?: string): string =>
  JSON.stringify({ event, data: { secret: 'frame-data' }, ...(id === undefined ? {} : { id }) });

describe('failures on a route without onError', () => {
  it('logs a fault as an error with its stack, naming the route and the event', async () => {
    await withRoute(
      {
        events: {
          save: () => {
            throw new Error('database down at postgres://user:hunter2@db/app');
          },
        },
      },
      async (connect, logger) => {
        const { sink, transport } = await connect();
        sink.onMessage(frame('save', '1'));
        await settled();

        const lines = failures(logger);
        expect(lines).toHaveLength(1);
        expect(lines[0]?.level).toBe('error');
        expect(lines[0]?.metadata).toMatchObject({ path: '/ws/work', event: 'save' });
        expect(String(lines[0]?.metadata?.error)).toContain('database down');
        expect(String(lines[0]?.metadata?.stack)).toContain('handler-failures.test');
        const text = JSON.stringify(lines);
        expect(text).not.toContain('hunter2');
        expect(text).not.toContain('frame-data');
        expect(transport.sent).toEqual([
          '{"id":"1","error":{"status":500,"title":"Internal Server Error"}}',
        ]);
      },
    );
  });

  it("logs a caller's mistake as a warning without a stack", async () => {
    const mistake = withHttpStatusHint(new Error('no such room'), {
      status: 404,
      title: 'Not Found',
      detail: 'no such room',
    });
    await withRoute(
      { events: { join: () => Promise.reject(mistake) } },
      async (connect, logger) => {
        const { sink } = await connect();
        sink.onMessage(frame('join'));
        await settled();
        const lines = failures(logger);
        expect(lines.map((line) => line.level)).toEqual(['warn']);
        expect(lines[0]?.metadata).toEqual({
          path: '/ws/work',
          event: 'join',
          error: expect.stringContaining('no such room') as string,
        });
      },
    );
  });

  it.each([
    ['onOpen', { onOpen: () => Promise.reject(new Error('broken')) }],
    ['onMessage', { onMessage: () => Promise.reject(new Error('broken')) }],
    [
      'onClose',
      {
        onClose: () => {
          throw new Error('broken');
        },
      },
    ],
  ] satisfies [string, Handlers][])(
    'logs a failing %s without an event',
    async (_name, handlers) => {
      await withRoute(handlers, async (connect, logger) => {
        const { sink } = await connect();
        sink.onMessage('plain text');
        sink.onClose({ code: 1000, reason: '' });
        await settled();
        const lines = failures(logger);
        expect(lines.map((line) => line.level)).toEqual(['error']);
        expect(lines[0]?.metadata).not.toHaveProperty('event');
      });
    },
  );

  it('logs a failing behaviour, also for an event nothing handles', async () => {
    const refusing: IIngressBehavior = { handle: () => Promise.reject(new Error('throttle down')) };
    await withRoute(
      { events: { known: () => 1 } },
      async (connect, logger) => {
        const { sink } = await connect();
        sink.onMessage(frame('known', '1'));
        sink.onMessage(frame(`unknown-${'x'.repeat(100)}`, '2'));
        await settled();
        const lines = failures(logger);
        expect(lines.map((line) => line.level)).toEqual(['error', 'error']);
        expect(lines.map((line) => String(line.metadata?.event).length)).toEqual([5, 64]);
      },
      { behaviors: [refusing] },
    );
  });

  it('logs a reply that cannot be written as JSON once', async () => {
    await withRoute({ events: { big: () => ({ n: 1n }) } }, async (connect, logger) => {
      const { sink, transport } = await connect();
      sink.onMessage(frame('big', '1'));
      await settled();
      expect(failures(logger).map((line) => line.level)).toEqual(['error']);
      expect(transport.sent).toHaveLength(1);
    });
  });

  it('writes no error for a client that leaves before its acknowledgement', async () => {
    let finish = (): void => {};
    await withRoute(
      { events: { slow: () => new Promise<void>((resolve) => (finish = resolve)) } },
      async (connect, logger) => {
        const { sink } = await connect();
        sink.onMessage(frame('slow', '1'));
        sink.onClose({ code: 1001, reason: '' });
        finish();
        await settled();
        expect(failures(logger).map((line) => line.level)).toEqual(['debug']);
      },
    );
  });

  it("writes no error for a client that leaves before the handler's own send", async () => {
    let finish = (): void => {};
    await withRoute(
      {
        events: {
          slow: async (conn) => {
            await new Promise<void>((resolve) => (finish = resolve));
            conn.send('late');
          },
        },
      },
      async (connect, logger) => {
        const { sink } = await connect();
        sink.onMessage(frame('slow', '1'));
        sink.onClose({ code: 1001, reason: '' });
        finish();
        await settled();
        // The handler and its error reply both failed: one line.
        expect(failures(logger).map((line) => line.level)).toEqual(['debug']);
      },
    );
  });

  it('still logs another fault as an error after the client left', async () => {
    let finish = (): void => {};
    await withRoute(
      {
        events: {
          slow: async () => {
            await new Promise<void>((resolve) => (finish = resolve));
            throw new Error('database down');
          },
        },
      },
      async (connect, logger) => {
        const { sink } = await connect();
        sink.onMessage(frame('slow', '1'));
        sink.onClose({ code: 1001, reason: '' });
        finish();
        await settled();
        expect(failures(logger).map((line) => line.level)).toEqual(['error']);
      },
    );
  });

  it('warns about a send to another connection that has closed, and answers the caller', async () => {
    const open: IWebSocketConnection[] = [];
    await withRoute(
      {
        onOpen: (conn) => {
          open.push(conn);
        },
        events: {
          relay: () => {
            open[0]?.send('hello');
          },
        },
      },
      async (connect, logger) => {
        const gone = await connect();
        const caller = await connect();
        gone.sink.onClose({ code: 1001, reason: '' });
        caller.sink.onMessage(frame('relay', '1'));
        await settled();
        expect(failures(logger).map((line) => line.level)).toEqual(['warn']);
        expect(caller.transport.sent).toEqual([
          '{"id":"1","error":{"status":500,"title":"Internal Server Error"}}',
        ]);
      },
    );
  });

  it('keeps a socket error at debug', async () => {
    await withRoute({ onMessage: () => {} }, async (connect, logger) => {
      const { sink } = await connect();
      sink.onError(new Error('invalid frame'));
      expect(failures(logger)).toEqual([
        {
          level: 'debug',
          message: 'websocket: socket error',
          metadata: { path: '/ws/work', error: expect.stringContaining('invalid frame') as string },
        },
      ]);
    });
  });

  it('survives a logger that throws, and an application without one', async () => {
    const throwing = createFakeLogger();
    const broken: ILogger = {
      ...throwing,
      error: () => {
        throw new Error('log sink down');
      },
    };
    for (const logger of [broken, false] as const) {
      await withRoute(
        {
          events: {
            save: () => {
              throw new Error('broken');
            },
          },
        },
        async (connect) => {
          const { sink, transport } = await connect();
          sink.onMessage(frame('save', '1'));
          await settled();
          expect(transport.sent).toHaveLength(1);
        },
        { logger },
      );
    }
  });
});

describe('failures on a route with onError', () => {
  it('hands over every failure and logs none', async () => {
    const seen: string[] = [];
    await withRoute(
      {
        onError: (_conn, error) => {
          seen.push(error.message);
        },
        events: {
          save: async (conn) => {
            conn.close();
            await Promise.resolve();
            throw new Error('broken');
          },
        },
      },
      async (connect, logger) => {
        const { sink } = await connect();
        sink.onMessage(frame('save', '1'));
        await settled();
        sink.onError(new Error('invalid frame'));
        // The refused error reply first, then the handler's own failure.
        expect(seen).toEqual([
          expect.stringContaining('it is not open'),
          'broken',
          'invalid frame',
        ]);
        expect(failures(logger)).toEqual([]);
      },
    );
  });
});
