/** What a stop does with running handlers, and where a failure goes without a logger. */
import { describe, expect, it } from 'vitest';
import type { IEventBus, ILogger, IPlugin, IRuntimeServices } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { createRuntimeServices, RuntimePlugin } from '@setu-ts/runtime';
import { registeredLogger } from '../../../../test/fixtures/registered-logger.ts';
import { EventsPlugin } from '../../src/index.ts';
import type { EventsPluginOptions } from '../../src/index.ts';

type Line = readonly [
  level: string,
  message: string,
  metadata: Record<string, unknown> | undefined,
];

function recordingLogger(lines: Line[]): ILogger {
  const write =
    (level: string) =>
    (message: string, metadata?: Record<string, unknown>): void => {
      lines.push([level, message, metadata]);
    };
  const logger: ILogger = {
    level: 'trace',
    fatal: write('fatal'),
    error: write('error'),
    warn: write('warn'),
    info: () => {},
    debug: () => {},
    trace: () => {},
    child: () => logger,
  };
  return logger;
}

const event = (type: string) => ({ type, id: type, occurredOn: new Date(0), data: null });
const later = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Registers a resource that closes when the application does. */
function resource(state: { open: boolean }): IPlugin {
  return {
    name: 'resource',
    version: '1.0.0',
    register: (ctx) => {
      ctx.lifecycle.onClose(() => {
        state.open = false;
      });
    },
  };
}

async function started(
  options: EventsPluginOptions,
  plugins: readonly IPlugin[],
  hookTimeoutMs?: number,
) {
  const app = createApplication({ plugins: [RuntimePlugin(), ...plugins, EventsPlugin(options)] });
  await app.start(hookTimeoutMs === undefined ? {} : { hookTimeoutMs });
  return { app, bus: app.services.get<IEventBus>(CAPABILITIES.EVENTS) };
}

describe('EventsPlugin at a stop', () => {
  it('waits for running handlers and for the events they publish, before anything closes', async () => {
    const lines: Line[] = [];
    const state = { open: true };
    const done: string[] = [];
    const { app, bus } = await started({ async: true }, [
      registeredLogger(recordingLogger(lines)),
      resource(state),
    ]);
    bus.subscribe('first', async () => {
      await later(20);
      done.push(`first ${state.open}`);
      await bus.publish(event('second'));
    });
    bus.subscribe('second', async () => {
      await later(20);
      done.push(`second ${state.open}`);
    });
    await bus.publish(event('first'));
    expect(done).toEqual([]);
    await app.stop();
    expect(done).toEqual(['first true', 'second true']);
    expect(lines.filter(([level]) => level === 'warn')).toEqual([]);
  });

  it('waits for events another plugin publishes while it finishes, in either plugin order', async () => {
    for (const before of [true, false]) {
      const state = { open: true };
      const done: string[] = [];
      const drains: IPlugin = {
        name: 'drains',
        version: '1.0.0',
        register: (ctx) => {
          ctx.lifecycle.onShutdown(async () => {
            await later(10);
            await ctx.services.get<IEventBus>(CAPABILITIES.EVENTS).publish(event('last'));
          });
        },
      };
      const events = EventsPlugin({ async: true });
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          resource(state),
          ...(before ? [drains, events] : [events, drains]),
        ],
      });
      await app.start();
      app.services.get<IEventBus>(CAPABILITIES.EVENTS).subscribe('last', async () => {
        await later(20);
        done.push(`last ${state.open}`);
      });
      await app.stop();
      expect(done).toEqual(['last true']);
    }
  });

  it('waits for an asynchronous errorHandler, which publish does not wait for', async () => {
    const state = { open: true };
    const done: string[] = [];
    const errorHandler = async (): Promise<void> => {
      await later(20);
      done.push(`saved ${state.open}`);
    };
    const { app, bus } = await started({ errorHandler }, [resource(state)]);
    bus.subscribe('bad', () => {
      throw new Error('bad');
    });
    await bus.publish(event('bad'));
    expect(done).toEqual([]);
    await app.stop();
    expect(done).toEqual(['saved true']);
  });

  it('waits for an errorHandler that returns a lazy query, and runs it once', async () => {
    const state = { open: true };
    const done: string[] = [];
    const query = {
      then(resolve: (value: void) => void) {
        void later(20).then(() => {
          done.push(`written ${state.open}`);
          resolve();
        });
      },
    };
    const { app, bus } = await started({ errorHandler: () => query as never }, [resource(state)]);
    bus.subscribe('bad', () => {
      throw new Error('bad');
    });
    await bus.publish(event('bad'));
    await app.stop();
    expect(done).toEqual(['written true']);
  });

  it('says how many events were cut off when the hook time is over', async () => {
    const lines: Line[] = [];
    const { app, bus } = await started(
      { async: true },
      [registeredLogger(recordingLogger(lines))],
      30,
    );
    const release = Promise.withResolvers<void>();
    bus.subscribe('stuck', () => release.promise);
    await bus.publish(event('stuck'));
    await bus.publish(event('stuck'));
    await expect(app.stop()).rejects.toThrow(
      "Plugin 'events-plugin' shutdown hook timed out after 30 ms.",
    );
    expect(lines).toContainEqual([
      'warn',
      'Event handling was unfinished when the application closed',
      { unfinished: 2 },
    ]);
    release.resolve();
  });
});

describe('EventsPlugin without a logger', () => {
  function quietRuntime(records: unknown[]): IPlugin {
    const runtime: IRuntimeServices = {
      ...createRuntimeServices(),
      reportError: (record) => void records.push(record),
    };
    return {
      name: 'runtime',
      version: '1.0.0',
      provides: [CAPABILITIES.RUNTIME],
      priority: 0,
      register: (ctx) => ctx.services.register(CAPABILITIES.RUNTIME, runtime),
    };
  }

  it('reports a failing handler and a failing errorHandler, with URL passwords masked', async () => {
    for (const [options, msg] of [
      [{}, 'Event handler failed'],
      [
        {
          errorHandler: (error: unknown) => {
            throw error;
          },
        },
        'Event errorHandler failed',
      ],
    ] as const) {
      const records: Record<string, unknown>[] = [];
      const app = createApplication({ plugins: [quietRuntime(records), EventsPlugin(options)] });
      await app.start();
      const bus = app.services.get<IEventBus>(CAPABILITIES.EVENTS);
      bus.subscribe('broken', () => {
        throw new Error('no answer from redis://user:pass-word@cache:6379');
      });
      await bus.publish(event('broken'));
      await app.stop();
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ level: 'error', msg, error: { name: 'Error' } });
      expect(JSON.stringify(records)).not.toContain('pass-word');
      expect(JSON.stringify(records)).toContain('cache:6379');
    }
  });
});
