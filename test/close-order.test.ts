import { setImmediate } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CAPABILITIES, PLUGIN_PRIORITY } from '@setu-ts/common';
import type { EventHandler, IPlugin, IServiceRegistry, MessageHandler } from '@setu-ts/common';
import { CachePlugin } from '../packages/cache-plugin/src/index.ts';
import {
  createDatabaseIdempotencyStore,
  createDatabaseOutboxStore,
  DatabasePlugin,
  MemoryAdapter,
} from '../packages/database-plugin/src/index.ts';
import type { IUnitOfWork } from '../packages/database-plugin/src/index.ts';
import { DiPlugin } from '../packages/di-plugin/src/index.ts';
import { EventsPlugin, InMemoryEventBus } from '../packages/events-plugin/src/index.ts';
import { IdempotencyPlugin } from '../packages/idempotency-plugin/src/index.ts';
import { createApplication } from '../packages/kernel/src/index.ts';
import {
  EventsMessagingBridge,
  InMemoryBroker,
  MessagingPlugin,
  onIntegrationEvent,
} from '../packages/messaging-plugin/src/index.ts';
import {
  FakeInboxStore,
  envelope,
  hired,
} from '../packages/messaging-plugin/test/fixtures/inbox.ts';
import { orderPlaced } from '../packages/messaging-plugin/test/fixtures/outbox.ts';
import { QueuePlugin } from '../packages/queue-plugin/src/index.ts';
import { RealtimeBackplanePlugin } from '../packages/realtime-backplane-plugin/src/index.ts';
import { RuntimePlugin } from '../packages/runtime/src/index.ts';
import { SchedulerPlugin } from '../packages/scheduler-plugin/src/index.ts';

const STOP = 'stop';
const INIT = 'failed init';
const BOOTSTRAP = 'failed bootstrap';
const EARLY_INIT = 'failed init of an earlier plugin';
const REGISTER = 'failed registration';
const failure = new Error('startup did not complete');
type Exit = typeof STOP | typeof INIT | typeof BOOTSTRAP | typeof EARLY_INIT | typeof REGISTER;

afterEach(() => {
  vi.restoreAllMocks();
});

function application(
  plugins: IPlugin[],
  exit: Exit,
  prepare: (services: IServiceRegistry) => void | Promise<void>,
) {
  const trigger = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const work = async (services: IServiceRegistry): Promise<void> => {
    await prepare(services);
    ready.resolve();
    if (exit === STOP) return;
    await trigger.promise;
    throw failure;
  };
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      {
        name: 'earlier-plugin',
        version: '1.0.0',
        priority: PLUGIN_PRIORITY.HIGHEST,
        register(ctx) {
          if (exit === EARLY_INIT) ctx.lifecycle.onInit(() => work(ctx.services));
        },
      },
      ...plugins,
      {
        name: 'application-work',
        version: '1.0.0',
        priority: PLUGIN_PRIORITY.LOWEST,
        async register(ctx) {
          if (exit === REGISTER) await work(ctx.services);
          if (exit === INIT) ctx.lifecycle.onInit(() => work(ctx.services));
          if (exit === STOP || exit === BOOTSTRAP) {
            ctx.lifecycle.onBootstrap(() => work(ctx.services));
          }
        },
      },
    ],
  });
  return {
    async run(whileClosing: () => void | Promise<void> = () => {}): Promise<void> {
      const starting = app.start();
      try {
        if (exit === STOP) {
          await starting;
          const stopping = app.stop();
          try {
            await whileClosing();
          } finally {
            await stopping;
          }
        } else {
          // Report a startup failure during preparation instead of waiting for the gate.
          await Promise.race([starting, ready.promise]);
          const failed = expect(starting).rejects.toBe(failure);
          trigger.resolve();
          try {
            await whileClosing();
          } finally {
            await failed;
          }
        }
      } finally {
        await app.stop();
      }
    },
  };
}

async function writeAndRead(services: IServiceRegistry, id: string): Promise<void> {
  const repository = services
    .get(CAPABILITIES.DATABASE)
    .getRepository<{ id: string }>('FinishedWork');
  await repository.create({ id });
  expect(await repository.findById(id)).toEqual({ id });
}

describe.each(['forward', 'reverse'] as const)('plugins listed %s', (order) => {
  const listed = (plugins: IPlugin[]): IPlugin[] =>
    order === 'forward' ? plugins : plugins.toReversed();

  it.each([STOP, INIT, BOOTSTRAP, EARLY_INIT, REGISTER] as const)(
    'disposes DI with its services available after %s',
    async (exit) => {
      const disposed = vi.fn();
      // A failed start preserves the startup error, so capture disposal errors here.
      const errors: unknown[] = [];
      const app = application(
        listed([
          DiPlugin(),
          DatabasePlugin({ type: 'memory' }),
          CachePlugin({ store: 'memory' }),
          QueuePlugin({ adapter: 'memory' }),
          MessagingPlugin(),
          IdempotencyPlugin({
            transactional: { store: createDatabaseIdempotencyStore(), purge: { schedule: false } },
          }),
        ]),
        exit,
        async (services) => {
          const container = services.get(CAPABILITIES.DI_CONTAINER);
          const cache = services.get(CAPABILITIES.CACHE);
          const queue = services.get(CAPABILITIES.QUEUE);
          const broker = services.get(CAPABILITIES.MESSAGING);
          const delivery = Promise.withResolvers<string>();
          await broker.subscribe<string>('dispose', delivery.resolve, { fanOut: true });
          container.register(
            'cleanup',
            { useValue: {} },
            {
              dispose: async () => {
                disposed();
                const steps = [
                  () => writeAndRead(services, 'dispose'),
                  async () => {
                    // It has no store before its init hook ran.
                    if (exit === EARLY_INIT || exit === REGISTER) return;
                    const result = await services
                      .get(CAPABILITIES.IDEMPOTENCY)
                      .within<string, IUnitOfWork>(
                        {
                          key: 'dispose',
                          namespace: 'close',
                          scope: 'app',
                          fingerprint: 'dispose',
                        },
                        async (uow) => {
                          const repo = uow.getRepository<{ id: string }>('FinishedWork');
                          await repo.create({ id: 'transaction' });
                          return 'transaction';
                        },
                      );
                    expect(result.value).toBe('transaction');
                    const db = services.get(CAPABILITIES.DATABASE);
                    expect(await db.getRepository('FinishedWork').findById('transaction')).toEqual({
                      id: 'transaction',
                    });
                  },
                  async () => {
                    await cache.set('dispose', 1);
                    expect(await cache.get('dispose')).toBe(1);
                  },
                  async () => {
                    const id = await queue.add('dispose', { value: 1 });
                    expect(await queue.getJob('dispose', id)).toMatchObject({ id });
                  },
                  async () => {
                    await broker.publish('dispose', 'delivered');
                    expect(await delivery.promise).toBe('delivered');
                  },
                ];
                for (const step of steps) {
                  try {
                    await step();
                  } catch (error) {
                    errors.push(error);
                  }
                }
              },
            },
          );
          container.resolve('cleanup');
        },
      );
      await app.run();
      expect(disposed).toHaveBeenCalledTimes(1);
      expect(errors).toEqual([]);
    },
  );

  describe.each([STOP, INIT, BOOTSTRAP, EARLY_INIT, REGISTER] as const)('after %s', (exit) => {
    it.each(['queue', 'scheduler', 'messaging'] as const)(
      'finishes database work started by %s before closing',
      async (kind) => {
        const release = Promise.withResolvers<void>();
        const entered = Promise.withResolvers<void>();
        const finished = Promise.withResolvers<void>();
        const disconnect = vi.spyOn(MemoryAdapter.prototype, 'disconnect');
        const received = vi.fn();
        const app = application(
          listed([
            DatabasePlugin({ type: 'memory' }),
            DiPlugin(),
            QueuePlugin({ adapter: 'memory' }),
            SchedulerPlugin(),
            MessagingPlugin(),
          ]),
          exit,
          async (services) => {
            const container = services.get(CAPABILITIES.DI_CONTAINER);
            const resource = {};
            container.register('worker-resource', { useValue: resource });
            const db = services.get(CAPABILITIES.DATABASE);
            const work = async (): Promise<void> => {
              try {
                await db.transaction(async (uow) => {
                  await uow.getRepository<{ id: string }>('FinishedWork').create({ id: kind });
                  entered.resolve();
                  await release.promise;
                  if (exit === BOOTSTRAP) {
                    expect(container.resolve('worker-resource')).toBe(resource);
                  }
                });
                expect(await db.getRepository('FinishedWork').findById(kind)).toEqual({ id: kind });
                received();
                finished.resolve();
              } catch (error) {
                entered.reject(error);
                finished.reject(error);
              }
            };
            // Keep the handler's outcome observable even if a processor absorbs an error.
            void finished.promise.catch(() => {});
            if (kind === 'queue') {
              const queue = services.get(CAPABILITIES.QUEUE);
              queue.process('write', work);
              await queue.add('write', {});
            } else if (kind === 'scheduler') {
              await services.get(CAPABILITIES.SCHEDULER).delay('write', 1, work);
            } else {
              const broker = services.get(CAPABILITIES.MESSAGING);
              await broker.subscribe('write', work, { fanOut: true });
              await broker.publish('write', {});
            }
            await entered.promise;
          },
        );

        await app.run(async () => {
          await setImmediate();
          try {
            expect(disconnect).not.toHaveBeenCalled();
          } finally {
            release.resolve();
          }
          await finished.promise;
        });
        expect(received).toHaveBeenCalledTimes(1);
        expect(disconnect).toHaveBeenCalledTimes(1);
      },
    );

    // The outbox and the inbox have no store before their init hooks ran.
    it.skipIf(exit === EARLY_INIT || exit === REGISTER)(
      'settles an outbox sweep before disconnecting and handles an inbox delivery during disconnect',
      async () => {
        const publishing = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const inboxCommitted = vi.fn();
        const publish = InMemoryBroker.prototype.publish;
        vi.spyOn(InMemoryBroker.prototype, 'publish').mockImplementation(async function (
          this: InMemoryBroker,
          ...args: Parameters<InMemoryBroker['publish']>
        ) {
          if (args[0] === orderPlaced.topic) {
            publishing.resolve();
            await release.promise;
          }
          await publish.apply(this, args);
        });
        const disconnect = InMemoryBroker.prototype.disconnect;
        const closed = vi
          .spyOn(InMemoryBroker.prototype, 'disconnect')
          .mockImplementation(async function (this: InMemoryBroker) {
            try {
              await publish.call(this, hired.topic, envelope('during-close'));
              await vi.waitFor(() => expect(inbox.rows.size).toBe(1));
            } finally {
              await disconnect.call(this);
            }
          });
        let sweep: Promise<unknown> | undefined;
        const inbox = new FakeInboxStore();
        const app = application(
          listed([
            DatabasePlugin({ type: 'memory' }),
            MessagingPlugin({
              outbox: { store: createDatabaseOutboxStore(), relay: { schedule: false } },
              inbox: { store: inbox, purge: { schedule: false } },
              subscriptions: [
                onIntegrationEvent(
                  hired,
                  (payload) => {
                    expect(payload.personId).toBe('p-1');
                    inboxCommitted();
                  },
                  { inbox: { consumer: 'people' } },
                ),
              ],
            }),
          ]),
          exit,
          async (services) => {
            const db = services.get(CAPABILITIES.DATABASE);
            const outbox = services.get(CAPABILITIES.OUTBOX);
            await db.transaction((uow) => outbox.write(uow, orderPlaced, { n: 1 }));
            sweep = outbox.sweep();
            await Promise.race([
              publishing.promise,
              sweep.then(() => {
                throw new Error('The sweep finished before publishing entered');
              }),
            ]);
          },
        );
        await app.run(async () => {
          await setImmediate();
          try {
            expect(closed).not.toHaveBeenCalled();
          } finally {
            release.resolve();
          }
          await expect(sweep).resolves.toMatchObject({ published: 1 });
        });
        expect(closed).toHaveBeenCalledOnce();
        expect(inboxCommitted).toHaveBeenCalledOnce();
        expect(inbox.rows.size).toBe(1);
      },
    );

    it('unsubscribes the event bridge and backplane while the broker is connected', async () => {
      let connected = false;
      const unsubscribed: [string, boolean][] = [];
      const disconnect = InMemoryBroker.prototype.disconnect;
      vi.spyOn(InMemoryBroker.prototype, 'disconnect').mockImplementation(async function (
        this: InMemoryBroker,
      ) {
        connected = false;
        await disconnect.call(this);
      });
      const subscribeEvents = InMemoryEventBus.prototype.subscribe;
      vi.spyOn(InMemoryEventBus.prototype, 'subscribe').mockImplementation(function <T>(
        this: InMemoryEventBus,
        type: string,
        handler: EventHandler<T>,
      ) {
        const unsubscribe = subscribeEvents.call(this, type, handler as EventHandler);
        return () => {
          unsubscribed.push(['events', connected]);
          unsubscribe();
        };
      });
      const subscribeMessages = InMemoryBroker.prototype.subscribe;
      vi.spyOn(InMemoryBroker.prototype, 'subscribe').mockImplementation(async function <T>(
        this: InMemoryBroker,
        topic: string,
        handler: MessageHandler<T>,
        options?: Parameters<InMemoryBroker['subscribe']>[2],
      ) {
        const subscription = await subscribeMessages.call(
          this,
          topic,
          handler as MessageHandler,
          options,
        );
        return {
          ...subscription,
          unsubscribe: async () => {
            unsubscribed.push(['backplane', this.isReady()]);
            await subscription.unsubscribe();
          },
        };
      });
      const app = application(
        listed([
          MessagingPlugin(),
          EventsPlugin(),
          EventsMessagingBridge({ eventTypes: ['closed'] }),
          RealtimeBackplanePlugin({ transport: 'messaging' }),
        ]),
        exit,
        () => {
          connected = true;
        },
      );
      await app.run();
      expect(unsubscribed.toSorted()).toEqual([
        ['backplane', true],
        ['events', true],
      ]);
    });
  });
});
