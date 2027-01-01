import { denoBinary, run as runProcess } from '../../../../test/node-helpers.ts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BatchConsumptionUnsupportedError,
  CAPABILITIES,
  DuplicateProcessorError,
  fromNodeRedis,
} from '@setu-ts/common';
import type {
  ICommandBus,
  IEventBus,
  IMessageBroker,
  IQueryBus,
  IQueue,
  IScheduler,
  ProcessOptions,
} from '@setu-ts/common';
import { CqrsPlugin } from '@setu-ts/cqrs-plugin';
import { EventsPlugin } from '@setu-ts/events-plugin';
import { createApplication } from '@setu-ts/kernel';
import { MessagingPlugin } from '@setu-ts/messaging-plugin';
import { QueuePlugin } from '@setu-ts/queue-plugin';
import { RuntimePlugin } from '@setu-ts/runtime';
import { SchedulerPlugin, SchedulerLockUnavailableError } from '@setu-ts/scheduler-plugin';

import {
  CommandHandler,
  Controller,
  Cron,
  Delay,
  Every,
  Get,
  OnEvent,
  OnJobEvent,
  Processor,
  QueryHandler,
  Subscribe,
  SubscribeBatch,
  UseGuards,
  UseIngressBehaviors,
  UseMiddleware,
  UsePipelineBehaviors,
} from '../../src/index.ts';
import type { SetuClassDecorator } from '../../src/index.ts';
import { DecoratorPlugin } from '../../src/plugin/decorator-plugin.ts';
import { metadataStore } from '../../src/metadata/metadata-store.ts';
import { nodeRedisFake } from '../../../common/test/fixtures/node-redis-fake.ts';
import { FakeRuntime } from '../../../scheduler-plugin/test/fixtures/fake-runtime.ts';

async function until(predicate: () => boolean, description: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

describe('decorated non-HTTP ingress through real plugins', () => {
  beforeEach(() => {
    metadataStore.clear();
  });

  it('refuses a decorated handler beside a declared one, and leaves code free to replace', async () => {
    class Orders {
      @CommandHandler('order.place')
      place(): string {
        return 'decorated';
      }
      @QueryHandler('order.get')
      get(): string {
        return 'decorated';
      }
    }
    const handler = { handle: () => 'declared' };
    const start = async (options: Parameters<typeof CqrsPlugin>[0]) => {
      const app = createApplication({
        plugins: [RuntimePlugin(), CqrsPlugin(options), DecoratorPlugin({ ingress: [Orders] })],
      });
      await app.start();
      return app;
    };
    await expect(
      start({ commandHandlers: [{ type: 'order.place', handler: () => handler }] }),
    ).rejects.toThrow(
      'commandHandlers[0] and Orders.place both handle the command "order.place". ',
    );
    await expect(start({ queryHandlers: [{ type: 'order.get', handler }] })).rejects.toThrow(
      'queryHandlers[0] and Orders.get both handle the query "order.get". ',
    );
    const app = await start({ commandHandlers: [{ type: 'other', handler }] });
    try {
      const bus = app.services.get<ICommandBus>(CAPABILITIES.COMMAND_BUS);
      expect(await bus.execute({ type: 'order.place', data: {} })).toBe('decorated');
      bus.register('order.place', handler);
      expect(await bus.execute({ type: 'order.place', data: {} })).toBe('declared');
    } finally {
      await app.stop();
    }
  });

  it('delivers a real domain event to an @OnEvent method', async () => {
    const received: string[] = [];
    class EventHandlers {
      @OnEvent('user.created')
      handle(event: { readonly data: { readonly id: string } }): void {
        received.push(event.data.id);
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), EventsPlugin(), DecoratorPlugin({ ingress: [EventHandlers] })],
    });
    await app.start();
    const events = app.services.get<IEventBus>(CAPABILITIES.EVENTS);
    await events.publish({
      type: 'user.created',
      id: 'event-1',
      occurredOn: new Date(0),
      data: { id: 'user-1' },
    });
    expect(received).toEqual(['user-1']);
    await app.stop();
  });

  it('registers decorated command and query methods through real buses', async () => {
    const phases: string[] = [];
    class Requests {
      @CommandHandler('create-user')
      @UsePipelineBehaviors({
        handle: async (_request, next) => {
          phases.push('outer-before');
          const result = await next();
          phases.push('outer-after');
          return result;
        },
      })
      @UsePipelineBehaviors({
        handle: async (_request, next) => {
          phases.push('inner-before');
          const result = await next();
          phases.push('inner-after');
          return result;
        },
      })
      command(request: { readonly data: { readonly id: string } }): { readonly id: string } {
        phases.push('command');
        return { id: request.data.id };
      }

      @QueryHandler('find-user')
      query(request: { readonly data: { readonly id: string } }): { readonly id: string } {
        return { id: request.data.id };
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), CqrsPlugin(), DecoratorPlugin({ ingress: [Requests] })],
    });
    await app.start();
    const commands = app.services.get<ICommandBus>(CAPABILITIES.COMMAND_BUS);
    const queries = app.services.get<IQueryBus>(CAPABILITIES.QUERY_BUS);
    await expect(
      commands.execute({ type: 'create-user', data: { id: 'user-1' } }),
    ).resolves.toEqual({
      id: 'user-1',
    });
    await expect(queries.execute({ type: 'find-user', data: { id: 'user-2' } })).resolves.toEqual({
      id: 'user-2',
    });
    expect(phases).toEqual([
      'inner-before',
      'outer-before',
      'command',
      'outer-after',
      'inner-after',
    ]);
    await app.stop();
  });

  it('delivers a real broker message to a @Subscribe method', async () => {
    const received: string[] = [];
    class Subscribers {
      @Subscribe('user.created')
      handle(message: { readonly id: string }): void {
        received.push(message.id);
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), MessagingPlugin(), DecoratorPlugin({ ingress: [Subscribers] })],
    });
    await app.start();
    const broker = app.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);
    await broker.publish('user.created', { id: 'user-1' });
    await Promise.resolve();
    expect(received).toEqual(['user-1']);
    await app.stop();
  });

  it('refuses @SubscribeBatch through a real custom broker that omits it', async () => {
    class Ingest {
      @SubscribeBatch('ingest.events')
      handle(_messages: readonly unknown[]): void {}
    }
    const customBroker: IMessageBroker = {
      connect: () => Promise.resolve(),
      disconnect: () => Promise.resolve(),
      publish: () => Promise.resolve(),
      subscribe: () => Promise.resolve({ unsubscribe: () => Promise.resolve() }),
      request: () => Promise.resolve(null as never),
      respond: () => Promise.resolve({ unsubscribe: () => Promise.resolve() }),
    };

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        MessagingPlugin({ broker: 'custom', instance: customBroker }),
        DecoratorPlugin({ ingress: [Ingest] }),
      ],
    });
    try {
      await expect(app.start()).rejects.toMatchObject({
        name: BatchConsumptionUnsupportedError.name,
        broker: 'configured',
        message:
          "The configured broker does not implement subscribeBatch, which Ingest.handle (@SubscribeBatch 'ingest.events') needs; subscribe per message instead",
      });
    } finally {
      await app.stop();
    }
  });

  it('refuses a method-only ingress decorator applied at class position, naming the class without the reserved key', async () => {
    // TypeScript rejects `@Subscribe('t')` on a class; a JavaScript caller can
    // still apply it there. The record lands under the reserved class-position
    // key, and the refusal must name the class and the position — never the
    // reserved key, whose NUL byte a terminal shows invisibly and some log
    // sinks truncate at.
    const atClassLevel = (decorator: unknown): SetuClassDecorator =>
      decorator as SetuClassDecorator;

    @atClassLevel(Subscribe('class-position-topic'))
    class ClassPositionSubscriber {
      handle(): void {}
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        MessagingPlugin(),
        DecoratorPlugin({ ingress: [ClassPositionSubscriber] }),
      ],
    });
    let error: unknown;
    try {
      await app.start();
    } catch (caught) {
      error = caught;
    } finally {
      await app.stop();
    }
    expect(error).toBeInstanceOf(Error);
    const message = error instanceof Error ? error.message : String(error);
    expect(message).toContain('ClassPositionSubscriber');
    expect(message).toContain('class position');
    expect(message).not.toContain('\u0000');
  });

  it('keeps the reserved key out of a start-time check at class position', async () => {
    // The fanOut-with-queue refusal runs in the pre-pass, before the method is
    // looked up, so it labels the record itself: the class and the position.
    const atClassLevel = (decorator: unknown): SetuClassDecorator =>
      decorator as SetuClassDecorator;

    @atClassLevel(Subscribe('class-position-topic', { fanOut: true, queue: 'workers' }))
    class ClassPositionFanOut {
      handle(): void {}
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        MessagingPlugin(),
        DecoratorPlugin({ ingress: [ClassPositionFanOut] }),
      ],
    });
    let error: unknown;
    try {
      await app.start();
    } catch (caught) {
      error = caught;
    } finally {
      await app.stop();
    }
    if (!(error instanceof Error)) throw new Error('expected start() to refuse');
    expect(error.message).toContain(
      'ClassPositionFanOut (class position) (@Subscribe) declares fanOut',
    );
    expect(error.message).not.toContain('\u0000');
  });

  it('delivers a real memory-queue job to an @Processor method', async () => {
    const received: string[] = [];
    class Jobs {
      @Processor('email')
      process(job: { readonly data: { readonly id: string } }): void {
        received.push(job.data.id);
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        QueuePlugin({ adapter: 'memory', pollIntervalMs: 5 }),
        DecoratorPlugin({ ingress: [Jobs] }),
      ],
    });
    await app.start();
    const queue = app.services.get<IQueue>(CAPABILITIES.QUEUE);
    await queue.add('email', { id: 'message-1' });
    await until(() => received.length === 1, 'the decorated queue processor');
    expect(received).toEqual(['message-1']);
    await app.stop();
  });

  it('runs a base guard on the inherited HTTP route when the subclass is listed in both families', async () => {
    const order: string[] = [];

    @UseGuards((_ctx, next) => {
      order.push('guard');
      return next();
    })
    @Controller('/sub-base')
    class Base {
      @Get('/')
      read(): { readonly ok: boolean } {
        order.push('handler');
        return { ok: true };
      }

      @Processor('sub-job')
      process(): void {}
    }
    class Sub extends Base {}

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        QueuePlugin({ adapter: 'memory', pollIntervalMs: 5 }),
        DecoratorPlugin({ controllers: [Sub], ingress: [Sub] }),
      ],
    });
    try {
      await app.start();
      const response = await app.inject({ method: 'GET', url: '/sub-base' });
      expect(response.statusCode).toBe(200);
      expect(order).toEqual(['guard', 'handler']);
    } finally {
      await app.stop();
    }
  });

  it('starts a subclass whose BASE is listed, and the base class guard runs on the inherited route', async () => {
    // The exemption follows the declaring base's listing: with Base in
    // `controllers`, its routes register and enforce the class-level guard;
    // the subclass's ingress half registers the processor. (The cross-family
    // warning about Base's ingress is the pre-existing list-overlap warning —
    // the decorators are registered through the subclass, not ignored.)
    const order: string[] = [];
    const received: string[] = [];

    @UseGuards((_ctx, next) => {
      order.push('guard');
      return next();
    })
    @Controller('/sub-base-listed')
    class Base {
      @Get('/')
      read(): { readonly ok: boolean } {
        order.push('handler');
        return { ok: true };
      }

      @Processor('sub-job-listed')
      process(job: { readonly data: { readonly id: string } }): void {
        received.push(job.data.id);
      }
    }
    class Sub extends Base {}

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        QueuePlugin({ adapter: 'memory', pollIntervalMs: 5 }),
        DecoratorPlugin({ controllers: [Base], ingress: [Sub] }),
      ],
    });
    await app.start();
    try {
      const response = await app.inject({
        method: 'GET',
        url: 'http://localhost/sub-base-listed',
      });
      expect(response.statusCode).toBe(200);
      expect(order).toEqual(['guard', 'handler']);
      const queue = app.services.get<IQueue>(CAPABILITIES.QUEUE);
      await queue.add('sub-job-listed', { id: 'job-1' });
      await until(() => received.length === 1, 'the subclass-registered processor');
      expect(received).toEqual(['job-1']);
    } finally {
      await app.stop();
    }
  });

  it('refuses a @Processor option callback a constructor adds to the shared options object', async () => {
    // cr-a11e0ea4: `@Processor` keeps its options by reference, and the
    // decorator-only pre-pass reads them BEFORE construction — so a
    // constructor that adds `onCompleted` to the shared object would be
    // silently replaced by the `@OnJobEvent('completed')` binding built at
    // registration. The build of the registration's options re-refuses the
    // conflict: the same "Use one of the two" the pre-pass gives a literal
    // option.
    const procOpts: ProcessOptions = {};

    class Jobs {
      constructor() {
        (procOpts as { onCompleted?: unknown }).onCompleted = () => {};
      }

      @Processor('ctor-proc-opts-job', procOpts)
      process(): void {}

      @OnJobEvent('completed')
      done(): void {}
    }
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        QueuePlugin({ adapter: 'memory', pollIntervalMs: 5 }),
        DecoratorPlugin({ ingress: [Jobs] }),
      ],
    });
    try {
      await expect(app.start()).rejects.toThrow(/onCompleted.*Use one of the two/);
    } finally {
      await app.stop();
    }
  });

  it('starts a class listed in both lists and runs its class-level guard and middleware on the HTTP route', async () => {
    // #589: a class in BOTH `controllers` and `ingress` enforces its
    // class-level pipeline declarations on its HTTP routes, so the
    // class-level ingress refusal must not fire for it — while the ingress
    // half still registers.
    const order: string[] = [];
    const received: string[] = [];

    @Controller('/mixed')
    @UseGuards((_ctx, next) => {
      order.push('guard');
      return next();
    })
    @UseMiddleware((_ctx, next) => {
      order.push('middleware');
      return next();
    })
    class Mixed {
      @Get('/')
      read(): { readonly ok: boolean } {
        order.push('handler');
        return { ok: true };
      }

      @Processor('mixed-job')
      process(job: { readonly data: { readonly id: string } }): void {
        received.push(job.data.id);
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        QueuePlugin({ adapter: 'memory', pollIntervalMs: 5 }),
        DecoratorPlugin({ controllers: [Mixed], ingress: [Mixed] }),
      ],
    });
    await app.start();
    try {
      const response = await app.inject({ method: 'GET', url: 'http://localhost/mixed' });
      expect(response.statusCode).toBe(200);
      // Both class-level declarations run on the HTTP route.
      expect(order).toEqual(['guard', 'middleware', 'handler']);

      const queue = app.services.get<IQueue>(CAPABILITIES.QUEUE);
      await queue.add('mixed-job', { id: 'job-1' });
      await until(() => received.length === 1, 'the decorated queue processor');
      expect(received).toEqual(['job-1']);
    } finally {
      await app.stop();
    }
  });

  it('refuses class-level @UseGuards on a listed class whose @Controller has no HTTP routes', async () => {
    @Controller('/listed-no-routes')
    @UseGuards((_ctx, next) => next())
    class Listed {
      @Subscribe('listed.no-routes')
      handle(): void {}
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        MessagingPlugin(),
        DecoratorPlugin({ controllers: [Listed], ingress: [Listed] }),
      ],
    });
    try {
      await expect(app.start()).rejects.toThrow(
        'Listed uses @UseGuards with non-HTTP ingress. Listed registers no HTTP routes, so the ' +
          'class-level declaration would guard nothing. Use @UseIngressBehaviors or ' +
          '@UsePipelineBehaviors for the handler kind instead, or register HTTP routes on the class.',
      );
    } finally {
      await app.stop();
    }
  });

  it('refuses class-level @UseGuards on a listed class with no @Controller', async () => {
    @UseGuards((_ctx, next) => next())
    class Listed {
      @Subscribe('listed.no-controller')
      handle(): void {}
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        MessagingPlugin(),
        DecoratorPlugin({ controllers: [Listed], ingress: [Listed] }),
      ],
    });
    try {
      await expect(app.start()).rejects.toThrow(
        'Listed uses @UseGuards with non-HTTP ingress. Listed registers no HTTP routes, so the ' +
          'class-level declaration would guard nothing. Use @UseIngressBehaviors or ' +
          '@UsePipelineBehaviors for the handler kind instead, or register HTTP routes on the class.',
      );
    } finally {
      await app.stop();
    }
  });

  // The ingress kinds a listed class may carry with class-level `@UseGuards`:
  // any kind that is neither a gateway nor gRPC. The docs name this set, so the
  // test iterates it as data.
  const listedGuardKinds: readonly {
    readonly kind: string;
    readonly build: (guard: () => void) => {
      readonly target: new () => unknown;
      readonly provider: ReturnType<typeof QueuePlugin>;
    };
  }[] = [
    {
      kind: 'queue',
      build: (guard) => {
        @Controller('/kind-queue')
        @UseGuards((_ctx, next) => (guard(), next()))
        class Target {
          @Get('/')
          read(): { readonly ok: boolean } {
            return { ok: true };
          }
          @Processor('kind-queue-job')
          process(): void {}
        }
        return { target: Target, provider: QueuePlugin({ adapter: 'memory', pollIntervalMs: 5 }) };
      },
    },
    {
      kind: 'scheduler',
      build: (guard) => {
        @Controller('/kind-scheduler')
        @UseGuards((_ctx, next) => (guard(), next()))
        class Target {
          @Get('/')
          read(): { readonly ok: boolean } {
            return { ok: true };
          }
          @Every(3_600_000)
          tick(): void {}
        }
        return { target: Target, provider: SchedulerPlugin() };
      },
    },
    {
      kind: 'event',
      build: (guard) => {
        @Controller('/kind-event')
        @UseGuards((_ctx, next) => (guard(), next()))
        class Target {
          @Get('/')
          read(): { readonly ok: boolean } {
            return { ok: true };
          }
          @OnEvent('kind.event')
          handle(): void {}
        }
        return { target: Target, provider: EventsPlugin() };
      },
    },
    {
      kind: 'messaging',
      build: (guard) => {
        @Controller('/kind-messaging')
        @UseGuards((_ctx, next) => (guard(), next()))
        class Target {
          @Get('/')
          read(): { readonly ok: boolean } {
            return { ok: true };
          }
          @Subscribe('kind.messaging')
          handle(): void {}
        }
        return { target: Target, provider: MessagingPlugin() };
      },
    },
    {
      kind: 'CQRS',
      build: (guard) => {
        @Controller('/kind-cqrs')
        @UseGuards((_ctx, next) => (guard(), next()))
        class Target {
          @Get('/')
          read(): { readonly ok: boolean } {
            return { ok: true };
          }
          @CommandHandler('kind-command')
          execute(): void {}
        }
        return { target: Target, provider: CqrsPlugin() };
      },
    },
  ];

  it.each(listedGuardKinds)(
    'starts a listed $kind class with a class-level guard and runs the guard on its HTTP route',
    async ({ kind, build }) => {
      let guarded = 0;
      const { target, provider } = build(() => {
        guarded += 1;
      });
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          provider,
          DecoratorPlugin({ controllers: [target], ingress: [target] }),
        ],
      });
      await app.start();
      try {
        const path = kind === 'CQRS' ? 'cqrs' : kind;
        const response = await app.inject({ method: 'GET', url: `http://localhost/kind-${path}` });
        expect(response.statusCode).toBe(200);
        expect(guarded).toBe(1);
      } finally {
        await app.stop();
      }
    },
  );

  it('scopes a short-circuiting ingress behavior to its decorated processor', async () => {
    const phases: string[] = [];
    class Jobs {
      @Processor('email')
      @UseIngressBehaviors({
        handle: () => {
          phases.push('behavior');
        },
      })
      process(): void {
        phases.push('handler');
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        QueuePlugin({ adapter: 'memory', pollIntervalMs: 5 }),
        DecoratorPlugin({ ingress: [Jobs] }),
      ],
    });
    await app.start();
    const queue = app.services.get<IQueue>(CAPABILITIES.QUEUE);
    await queue.add('email', {});
    await until(() => phases.includes('behavior'), 'the processor behavior');
    expect(phases).toEqual(['behavior']);
    await app.stop();
  });

  it('delivers real scheduler work to @Cron and @Every methods', async () => {
    const received: string[] = [];
    class Jobs {
      @Cron('* * * * *')
      cron(): void {
        received.push('cron');
      }

      @Every(5)
      every(): void {
        received.push('every');
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), SchedulerPlugin(), DecoratorPlugin({ ingress: [Jobs] })],
    });
    await app.start();
    const scheduler = app.services.get<IScheduler>(CAPABILITIES.SCHEDULER);
    expect(await scheduler.getNextRun('cron')).toBeGreaterThan(0);
    await until(() => received.includes('every'), 'the decorated interval job');
    expect(received).toContain('every');
    await app.stop();
  });

  it('runs a @Delay method once and reads a zoned @Cron in its time zone', async () => {
    const received: string[] = [];
    class Jobs {
      @Delay(5)
      once(): void {
        received.push('once');
      }

      @Cron('0 3 * * *', { timeZone: 'Europe/Berlin' })
      purge(): void {}
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), SchedulerPlugin(), DecoratorPlugin({ ingress: [Jobs] })],
    });
    await app.start();
    try {
      const scheduler = app.services.get<IScheduler>(CAPABILITIES.SCHEDULER);
      const berlin = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Europe/Berlin',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      });
      // Read back independently of the scheduler: 03:00 on Berlin's wall clock.
      expect(berlin.format(await scheduler.getNextRun('purge'))).toBe('03:00');
      await until(() => received.includes('once'), 'the decorated one-shot job');
      // A one-shot is removed once it has run.
      await expect(scheduler.getNextRun('once')).rejects.toThrow();
      expect(received).toEqual(['once']);
    } finally {
      await app.stop();
    }
  });

  it('two @Processor methods for one job name stop the start', async () => {
    class Jobs {
      @Processor('email')
      first(): void {}
      @Processor('email')
      second(): void {}
    }
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        QueuePlugin({ adapter: 'memory', pollIntervalMs: 5 }),
        DecoratorPlugin({ ingress: [Jobs] }),
      ],
    });
    await expect(app.start()).rejects.toBeInstanceOf(DuplicateProcessorError);
  });

  it('a failed @Delay claim rejects start, closes the owned client and clears timers', async () => {
    const runtime = new FakeRuntime();
    const raw = nodeRedisFake();
    raw.sendCommand.mockImplementation((argv) =>
      argv[0] === 'SET' ? Promise.reject(new Error('Redis could not answer')) : Promise.resolve(0),
    );
    const client = fromNodeRedis(() => raw);
    const handler = vi.fn();
    class Jobs {
      @Delay(30, { timeoutMs: 10 })
      delayed(): void {
        handler();
      }
    }
    const app = createApplication({
      plugins: [
        RuntimePlugin({ platform: 'deno', adapters: { deno: () => runtime } }),
        SchedulerPlugin({
          distributedLock: { enabled: true, storage: 'redis', keyPrefix: 'test:', client },
          jobs: [{ trigger: 'every', name: 'periodic', intervalMs: 1000, handler }],
        }),
        DecoratorPlugin({ ingress: [Jobs] }),
      ],
    });
    await expect(app.start()).rejects.toBeInstanceOf(SchedulerLockUnavailableError);
    expect(client.status).toBe('end');
    expect(raw.isOpen).toBe(false);
    expect(runtime.getPendingTimerCount()).toBe(0);
    expect(handler).not.toHaveBeenCalled();
  });

  it('rejects start() when a @Cron time zone is not an IANA name', async () => {
    class Jobs {
      @Cron('0 3 * * *', { timeZone: 'Mars/Base' })
      purge(): void {}
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), SchedulerPlugin(), DecoratorPlugin({ ingress: [Jobs] })],
    });
    try {
      await expect(app.start()).rejects.toThrow(
        `Job 'purge': timeZone "Mars/Base" is not an IANA time zone name`,
      );
    } finally {
      await app.stop();
    }
  });

  it('round-trips a real WebSocket frame through a decorated gateway', async () => {
    // The probe imports `@setu-ts/*` by name. The Deno lane's generated config maps those to
    // workspace source; without it Deno resolves them through node_modules to an unbuilt
    // `dist/`. `--no-lock` keeps a test run from rewriting the committed lane lock, and
    // DENO_NO_PACKAGE_JSON stops the root package.json joining the resolution (M111e3).
    const result = await runProcess(denoBinary(), {
      env: { DENO_NO_PACKAGE_JSON: '1' },
      args: [
        'run',
        '--config',
        'test/deno-lane/lane.config.json',
        '--no-lock',
        '--allow-net',
        '--allow-read',
        '--allow-import',
        '--allow-env',
        '--allow-sys=hostname,osRelease',
        '--allow-write',
        'packages/decorator-plugin/test/fixtures/ingress-websocket-probe.ts',
      ],
    });
    expect(result.code, new TextDecoder().decode(result.stderr)).toBe(0);
  });
});
