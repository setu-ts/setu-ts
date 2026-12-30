/** What a stopping application waits for, through a real kernel application. */
import { describe, expect, it } from 'vitest';
import type { ILogger, IMessageBroker, IPlugin } from '@setu-ts/common';
import { CAPABILITIES } from '@setu-ts/common';
import { createDatabaseOutboxStore, DatabasePlugin } from '@setu-ts/database-plugin';
import type { IDatabaseService } from '@setu-ts/database-plugin';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { SchedulerPlugin } from '@setu-ts/scheduler-plugin';
import { createMockPlugin } from '@setu-ts/testing';
import { MessagingPlugin } from '../../src/index.ts';
import type { ICustomMessageBroker, IOutbox, MessagingPluginOptions } from '../../src/index.ts';
import { orderPlaced } from '../fixtures/outbox.ts';

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function start(
  options: MessagingPluginOptions,
  others: readonly IPlugin[] = [],
): Promise<{
  app: ReturnType<typeof createApplication>;
  broker: IMessageBroker;
  warnings: string[];
  events: string[];
}> {
  const warnings: string[] = [];
  const events: string[] = [];
  const quiet = (): void => {};
  const logger: ILogger = {
    trace: quiet,
    debug: quiet,
    info: quiet,
    warn: (message: string) => void warnings.push(message),
    error: quiet,
    fatal: quiet,
    child: () => logger,
  } as unknown as ILogger;
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      createMockPlugin({ name: 'logger', service: logger }),
      // Listed before messaging, so its close hook runs after the broker disconnects.
      {
        name: 'resource',
        version: '1.0.0',
        register(ctx) {
          ctx.lifecycle.onClose(() => void events.push('resource closed'));
        },
      },
      ...others,
      MessagingPlugin(options),
    ],
  });
  await app.start();
  const broker = app.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);
  return { app, broker, warnings, events };
}

describe('stopping with message handlers running', () => {
  it('waits, and a running handler can still publish and send requests', async () => {
    const { app, broker, events, warnings } = await start({});
    const gate = Promise.withResolvers<void>();
    await broker.respond('double', (n) => (n as number) * 2);
    await broker.subscribe('done', () => void events.push('second message handled'));
    await broker.subscribe('work', async (n) => {
      await gate.promise;
      const doubled = await broker.request('double', n);
      await broker.publish('done', doubled);
      events.push(`handled ${String(doubled)}`);
    });
    await broker.publish('work', 21);
    const stopping = app.stop();
    await wait(30);
    expect(events).toEqual([]);
    gate.resolve();
    await stopping;
    expect(events).toEqual(['second message handled', 'handled 42', 'resource closed']);
    expect(warnings).toEqual([]);
  });

  it('handles a message published while the application is still serving', async () => {
    const seen: unknown[] = [];
    const { app, broker } = await start({}, [
      {
        name: 'late-request',
        version: '1.0.0',
        optionalDependencies: [CAPABILITIES.MESSAGING],
        register(ctx) {
          // Shutdown hooks run in reverse, so this one runs before messaging's.
          ctx.lifecycle.onShutdown(() =>
            ctx.services.get<IMessageBroker>(CAPABILITIES.MESSAGING).publish('late', 1),
          );
        },
      },
    ]);
    await broker.subscribe('late', async (message) => {
      await wait(20);
      seen.push(message);
    });
    await app.stop();
    expect(seen).toEqual([1]);
  });

  it('stops waiting at the bound, with one warning', async () => {
    const { app, broker, warnings } = await start({ drainTimeoutMs: 60 });
    await broker.subscribe('t', () => new Promise(() => {}));
    await broker.publish('t', 1);
    await broker.publish('t', 2);
    const started = performance.now();
    await app.stop();
    expect(performance.now() - started).toBeGreaterThanOrEqual(55);
    expect(warnings).toEqual([
      'Messaging stopped waiting after 60 ms with 2 message handler(s) still running',
    ]);
  });

  it.each([
    ['0 does not wait for a running handler', 0, true],
    ['nothing running takes no time', 60_000, false],
  ])('%s', async (_label, drainTimeoutMs, running) => {
    const { app, broker, warnings } = await start({ drainTimeoutMs });
    await broker.subscribe('t', () => new Promise(() => {}));
    if (running) await broker.publish('t', 1);
    const started = performance.now();
    await app.stop();
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(warnings).toEqual([]);
  });

  it.each([false, true])('lets a finishing handler use the outbox (scheduled: %s)', async (on) => {
    const relay = on ? { intervalMs: 60_000 } : { schedule: false as const };
    const { app, broker } = await start({ outbox: { store: createDatabaseOutboxStore(), relay } }, [
      DatabasePlugin({ type: 'memory' }),
      ...(on ? [SchedulerPlugin()] : []),
    ]);
    const gate = Promise.withResolvers<void>();
    const outbox = app.services.get<IOutbox>(CAPABILITIES.OUTBOX);
    const db = app.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
    const relayed: unknown[] = [];
    let published: number | undefined;
    await broker.subscribe(orderPlaced.topic, (message) => void relayed.push(message));
    await broker.subscribe('work', async () => {
      await gate.promise;
      await db.transaction((uow) => outbox.write(uow, orderPlaced, { n: 1 }));
      published = (await outbox.sweep()).published;
    });
    await broker.publish('work', 1);
    const stopping = app.stop();
    gate.resolve();
    await stopping;
    expect(published).toBe(1);
    expect(relayed).toHaveLength(1);
  });
});

describe('stopping with a custom broker', () => {
  function custom(drain?: ICustomMessageBroker['drain']): {
    instance: ICustomMessageBroker;
    calls: string[];
  } {
    const calls: string[] = [];
    const never = (): Promise<never> => Promise.reject(new Error('unused'));
    return {
      calls,
      instance: {
        connect: () => Promise.resolve(),
        disconnect: () => {
          calls.push('disconnect');
          return Promise.resolve();
        },
        publish: never,
        subscribe: never,
        request: never,
        respond: never,
        ...(drain !== undefined
          ? {
              drain: (timeoutMs: number) => {
                calls.push(`drain ${timeoutMs}`);
                return drain(timeoutMs);
              },
            }
          : {}),
      },
    };
  }

  it('asks it once to drain, before it disconnects', async () => {
    const { instance, calls } = custom(() => Promise.resolve());
    const { app, warnings } = await start({ broker: 'custom', instance });
    await app.stop();
    expect(calls).toEqual(['drain 5000', 'disconnect']);
    expect(warnings).toEqual([]);
  });

  it.each([
    ['has no drain', undefined, 50, []],
    ['fails', () => Promise.reject(new Error('boom')), 50, [/did not drain: .*boom/]],
    ['never ends', () => new Promise<void>(() => {}), 50, [/no answer within 50 ms/]],
    ['never ends, with a bound of 0', () => new Promise<void>(() => {}), 0, []],
    [
      'fails, with a bound of 0',
      () => Promise.reject(new Error('boom')),
      0,
      [/did not drain: .*boom/],
    ],
  ])('stops when it %s', async (_label, drain, drainTimeoutMs, expected) => {
    const { instance, calls } = custom(drain);
    const { app, warnings } = await start({ broker: 'custom', instance, drainTimeoutMs });
    await app.stop();
    expect(calls.at(-1)).toBe('disconnect');
    expect(warnings).toEqual(expected.map((line) => expect.stringMatching(line)));
  });
});
