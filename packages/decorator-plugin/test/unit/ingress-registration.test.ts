import type { ContainerToken } from '@setu-ts/common';
import { beforeEach, describe, expect, it } from 'vitest';
import { BatchConsumptionUnsupportedError, CAPABILITIES } from '@setu-ts/common';
import type {
  BatchMessage,
  BatchSubscribeOptions,
  Constructor,
  CqrsRequest,
  IContainer,
  IEventBus,
  IGrpcService,
  IIngressBehavior,
  IJob,
  ILogger,
  ICommandBus,
  IMessageBroker,
  IPipelineBehavior,
  IQueryBus,
  IQueue,
  IScheduler,
  ISubscription,
  IWebSocketConnection,
  IWebSocketService,
  IngressContext,
  MessageHandler,
  ProcessOptions,
  ScheduleOptions,
  SubscribeOptions,
  WebSocketHandlers,
} from '@setu-ts/common';

import { Controller } from '../../src/decorators/controller.ts';
import { Get } from '../../src/decorators/http.ts';
import {
  CommandHandler,
  Cron,
  Every,
  Delay,
  Gateway,
  OnClose,
  OnEvent,
  OnJobEvent,
  OnMessage,
  OnOpen,
  Processor,
  QueryHandler,
  Respond,
  Subscribe,
  SubscribeBatch,
  Subscription,
  UseIngressBehaviors,
  UsePipelineBehaviors,
} from '../../src/decorators/ingress.ts';
import { GrpcMethod, GrpcService } from '../../src/decorators/grpc.ts';
import { Injectable } from '../../src/decorators/injection.ts';
import { UseGuards, UseInterceptors, UseMiddleware } from '../../src/decorators/pipeline.ts';
import { DecoratorPlugin } from '../../src/plugin/decorator-plugin.ts';
import { metadataStore } from '../../src/metadata/metadata-store.ts';
import { createFakeContext } from '../fixtures/fake-context.ts';
import {
  defineIntegrationEvent,
  InboxNotConfiguredError,
  onIntegrationEvent,
} from '@setu-ts/messaging-plugin';

interface RecordedProcessor {
  readonly name: string;
  readonly processor: unknown;
  readonly options: ProcessOptions | undefined;
}

function queueDouble(recorded: RecordedProcessor[]): IQueue {
  return {
    add: () => Promise.resolve('job-id'),
    addRecurring: async () => {},
    removeRecurring: () => Promise.resolve(false),
    listRecurring: () => Promise.resolve([]),
    process(name, processor, options): void {
      recorded.push({ name, processor, options });
    },
    getJob: () => Promise.resolve(null),
  };
}

interface RecordedSchedule {
  readonly name: string;
  readonly value: string | number;
  readonly invoke: (job: unknown) => Promise<void>;
  readonly options: ScheduleOptions | undefined;
}

function schedulerDouble(recorded: RecordedSchedule[]): IScheduler {
  return {
    cron(name, expression, handler, options): Promise<void> {
      recorded.push({
        name,
        value: expression,
        invoke: async (job) => await handler(job as never),
        options,
      });
      return Promise.resolve();
    },
    every(name, intervalMs, handler, options): Promise<void> {
      recorded.push({
        name,
        value: intervalMs,
        invoke: async (job) => await handler(job as never),
        options,
      });
      return Promise.resolve();
    },
    delay(name, delayMs, handler, options): Promise<void> {
      recorded.push({
        name,
        value: delayMs,
        invoke: async (job) => await handler(job as never),
        options,
      });
      return Promise.resolve();
    },
    pause: async () => {},
    resume: async () => {},
    remove: async () => {},
    getNextRun: () => Promise.resolve(0),
  };
}

interface RecordedGateway {
  readonly path: string;
  readonly handlers: WebSocketHandlers;
}

function websocketDouble(recorded: RecordedGateway[]): IWebSocketService {
  return {
    available: true,
    connectionCount: 0,
    roomCount: 0,
    route(path, handlers): void {
      recorded.push({ path, handlers });
    },
    room() {
      return {
        name: 'test',
        size: 0,
        add() {},
        remove() {},
        broadcast() {},
        broadcastJson() {},
        close() {},
        members: () => [],
      };
    },
    peek() {
      return undefined;
    },
  };
}

/** Presence-only provider doubles: the pre-pass only checks `has()`. */
function eventsDouble(): IEventBus {
  return {
    publish: () => Promise.resolve(),
    publishBatch: () => Promise.resolve(),
    subscribe: () => () => {},
  };
}

function commandBusDouble(): ICommandBus {
  return { register: () => {}, execute: () => Promise.reject(new Error('unused in test')) };
}

function queryBusDouble(): IQueryBus {
  return { register: () => {}, execute: () => Promise.reject(new Error('unused in test')) };
}

function grpcDouble(): IGrpcService {
  return {
    addService: () => {},
    handleRequest: () => Promise.reject(new Error('unused in test')),
    available: true,
  };
}

function websocketConnection(): IWebSocketConnection {
  return {
    id: 'connection-1',
    path: '/notifications',
    readyState: 'open',
    isOpen: true,
    data: new Map(),
    send() {},
    sendJson() {},
    close() {},
  };
}

interface RecordedSubscribe {
  readonly topic: string;
  readonly options: SubscribeOptions | undefined;
}

interface RecordedBatch {
  readonly topic: string;
  readonly handler: (messages: readonly BatchMessage<unknown>[]) => void | Promise<void>;
  readonly options: BatchSubscribeOptions | undefined;
}

function batchBrokerDouble(
  subscribed: RecordedSubscribe[],
  recorded: RecordedBatch[],
): IMessageBroker {
  const base = brokerDouble(subscribed, () => ({ unsubscribe: () => Promise.resolve() }));
  return {
    ...base,
    subscribeBatch<T>(
      topic: string,
      handler: (messages: readonly BatchMessage<T>[]) => void | Promise<void>,
      options?: BatchSubscribeOptions,
    ) {
      recorded.push({
        topic,
        handler: handler as (messages: readonly BatchMessage<unknown>[]) => void | Promise<void>,
        options,
      });
      return Promise.resolve({ unsubscribe: () => Promise.resolve() });
    },
  };
}

function brokerDouble(
  recorded: RecordedSubscribe[],
  confirm: (topic: string, options: SubscribeOptions | undefined) => ISubscription,
): IMessageBroker {
  return {
    connect: () => Promise.resolve(),
    disconnect: () => Promise.resolve(),
    publish: () => Promise.resolve(),
    subscribe<T>(topic: string, _handler: MessageHandler<T>, options?: SubscribeOptions) {
      recorded.push({ topic, options });
      return Promise.resolve(confirm(topic, options));
    },
    request: () => Promise.reject(new Error('unused')),
    respond: () => Promise.reject(new Error('unused')),
  };
}

function recordingLogger(): { logger: ILogger; warns: { message: string; meta: unknown }[] } {
  const warns: { message: string; meta: unknown }[] = [];
  const logger: ILogger = {
    level: 'debug',
    fatal: () => {},
    error: () => {},
    warn: (message, meta) => {
      warns.push({ message, meta });
    },
    info: () => {},
    debug: () => {},
    trace: () => {},
    child: () => logger,
  };
  return { logger, warns };
}

describe('non-HTTP ingress registration', () => {
  beforeEach(() => {
    metadataStore.clear();
  });

  it('keeps the no-ingress plugin shape unchanged', async () => {
    const { ctx, lifecycleHooks } = createFakeContext();
    const plugin = DecoratorPlugin();
    expect(plugin.optionalDependencies).toEqual([
      CAPABILITIES.VALIDATION,
      CAPABILITIES.AUTHORIZATION,
      CAPABILITIES.AUTHORIZATION_POLICIES,
      CAPABILITIES.VIEW,
      CAPABILITIES.IDEMPOTENCY,
      // The provider checks for @Transactional/@Cacheable/@CacheEvict.
      CAPABILITIES.DATABASE,
      CAPABILITIES.CACHE,
    ]);
    await plugin.register(ctx);
    expect(lifecycleHooks.some((hook) => hook.phase === 'onInit')).toBe(false);
  });

  it('registers a decorated queue processor during onInit and binds its class instance', async () => {
    const calls: string[] = [];
    class Jobs {
      @Processor('email', { concurrency: 2 })
      process(job: IJob<{ readonly id: string }>): void {
        calls.push(job.data.id);
      }
    }

    const recorded: RecordedProcessor[] = [];
    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(CAPABILITIES.QUEUE, queueDouble(recorded));
    await DecoratorPlugin({ ingress: [Jobs] }).register(ctx);

    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    expect(hook).toBeDefined();
    await hook?.fn();
    expect(recorded).toHaveLength(1);
    expect(recorded[0].name).toBe('email');
    expect(recorded[0].options).toEqual({ concurrency: 2 });
    const processor = recorded[0].processor;
    if (typeof processor !== 'function') throw new Error('Queue processor was not registered.');
    await processor({
      id: 'job-1',
      name: 'email',
      data: { id: 'message' },
      attempts: 1,
    });
    expect(calls).toEqual(['message']);
  });

  it('refuses a decorated processor when QueuePlugin is absent', async () => {
    class Jobs {
      @Processor('email')
      process(): void {}
    }

    const { ctx, lifecycleHooks } = createFakeContext();
    await DecoratorPlugin({ ingress: [Jobs] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await expect(hook?.fn()).rejects.toThrow(/Jobs\.process.*QueuePlugin/);
  });

  it('scopes ingress behavior to the decorated processor', async () => {
    let handlerRan = false;
    class Jobs {
      @Processor('email')
      @UseIngressBehaviors({ handle: () => {} })
      process(): void {
        handlerRan = true;
      }
    }

    const recorded: RecordedProcessor[] = [];
    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(CAPABILITIES.QUEUE, queueDouble(recorded));
    await DecoratorPlugin({ ingress: [Jobs] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await hook?.fn();
    const processor = recorded[0].processor;
    if (typeof processor !== 'function') throw new Error('Queue processor was not registered.');
    await processor({ id: 'job-1', name: 'email', data: {}, attempts: 1 });
    expect(handlerRan).toBe(false);
  });

  it('composes every @UseIngressBehaviors application on one handler', async () => {
    const phases: string[] = [];
    class Jobs {
      @Processor('email')
      @UseIngressBehaviors({
        handle: async (_work, next) => {
          phases.push('outer-before');
          const result = await next();
          phases.push('outer-after');
          return result;
        },
      })
      @UseIngressBehaviors({
        handle: async (_work, next) => {
          phases.push('inner-before');
          const result = await next();
          phases.push('inner-after');
          return result;
        },
      })
      process(): void {
        phases.push('handler');
      }
    }

    const recorded: RecordedProcessor[] = [];
    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(CAPABILITIES.QUEUE, queueDouble(recorded));
    await DecoratorPlugin({ ingress: [Jobs] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await hook?.fn();
    const processor = recorded[0].processor;
    if (typeof processor !== 'function') throw new Error('Queue processor was not registered.');
    await processor({ id: 'job-1', name: 'email', data: {}, attempts: 1 });

    expect(phases).toEqual([
      'inner-before',
      'outer-before',
      'handler',
      'outer-after',
      'inner-after',
    ]);
  });

  it('resolves an ingress capability from the DI container', async () => {
    const recorded: RecordedProcessor[] = [];
    const queue = queueDouble(recorded);
    const container: IContainer = {
      register() {},
      resolve<T>(token: ContainerToken<T>): T {
        if (token === CAPABILITIES.QUEUE) return queue as unknown as T;
        throw new Error(`Unexpected token: ${token}`);
      },
      has(token: ContainerToken): boolean {
        return token === CAPABILITIES.QUEUE;
      },
      forRequest(): IContainer {
        return container;
      },
      dispose(): void {},
      createScope(): IContainer {
        return container;
      },
    };
    class Jobs {
      @Processor('email')
      process(): void {}
    }

    const { ctx, lifecycleHooks } = createFakeContext({ container });
    await DecoratorPlugin({ ingress: [Jobs] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await hook?.fn();

    expect(recorded).toHaveLength(1);
  });

  it('reuses an ingress target already registered as a service', async () => {
    let constructed = 0;
    @Injectable({ token: 'jobs' })
    class Jobs {
      constructor() {
        constructed += 1;
      }

      @Processor('email')
      process(): void {}
    }

    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(CAPABILITIES.QUEUE, queueDouble([]));
    await DecoratorPlugin({ services: [Jobs], ingress: [Jobs] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await hook?.fn();

    expect(constructed).toBe(1);
  });

  it('registers cron and interval handlers and preserves their options', async () => {
    const calls: string[] = [];
    class Jobs {
      @Cron('0 * * * *', { data: { source: 'cron' } })
      cron(job: IJob<{ readonly source: string }>): void {
        calls.push(job.data.source);
      }

      @Every(500, { data: { source: 'interval' } })
      every(job: IJob<{ readonly source: string }>): void {
        calls.push(job.data.source);
      }
    }

    const recorded: RecordedSchedule[] = [];
    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(CAPABILITIES.SCHEDULER, schedulerDouble(recorded));
    await DecoratorPlugin({ ingress: [Jobs] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await hook?.fn();

    expect(recorded.map(({ name, value, options }) => ({ name, value, options }))).toEqual([
      { name: 'cron', value: '0 * * * *', options: { data: { source: 'cron' } } },
      { name: 'every', value: 500, options: { data: { source: 'interval' } } },
    ]);
    await recorded[0].invoke({
      id: 'cron-1',
      name: 'cron',
      data: { source: 'cron' },
      attempts: 1,
    });
    await recorded[1].invoke({
      id: 'every-1',
      name: 'every',
      data: { source: 'interval' },
      attempts: 1,
    });
    expect(calls).toEqual(['cron', 'interval']);
  });

  it('registers a one-shot handler with @Delay and passes @Cron its time zone', async () => {
    const calls: string[] = [];
    class Jobs {
      @Cron('0 3 * * *', { timeZone: 'Europe/Berlin' })
      purge(): void {
        calls.push('purge');
      }

      @Delay(5_000, { data: { source: 'delay' } })
      warm(job: IJob<{ readonly source: string }>): void {
        calls.push(job.data.source);
      }
    }

    const recorded: RecordedSchedule[] = [];
    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(CAPABILITIES.SCHEDULER, schedulerDouble(recorded));
    await DecoratorPlugin({ ingress: [Jobs] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await hook?.fn();

    expect(recorded.map(({ name, value, options }) => ({ name, value, options }))).toEqual([
      { name: 'purge', value: '0 3 * * *', options: { timeZone: 'Europe/Berlin' } },
      { name: 'warm', value: 5_000, options: { data: { source: 'delay' } } },
    ]);
    await recorded[1].invoke({
      id: 'warm-1',
      name: 'warm',
      data: { source: 'delay' },
      attempts: 1,
    });
    expect(calls).toEqual(['delay']);
  });

  it('wraps a @Delay handler in its @UseIngressBehaviors chain, which can short-circuit it', async () => {
    let handlerRan = false;
    const kinds: string[] = [];
    class Jobs {
      @Delay(1_000)
      @UseIngressBehaviors({
        handle: (context) => {
          kinds.push(`${context.kind}:${context.name}`);
        },
      })
      once(): void {
        handlerRan = true;
      }
    }

    const recorded: RecordedSchedule[] = [];
    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(CAPABILITIES.SCHEDULER, schedulerDouble(recorded));
    await DecoratorPlugin({ ingress: [Jobs] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await hook?.fn();
    await recorded[0].invoke({ id: 'once-1', name: 'once', data: undefined, attempts: 1 });
    expect(kinds).toEqual(['scheduler:once']);
    expect(handlerRan).toBe(false);
  });

  it('registers gateway lifecycle methods and invokes each bound method', async () => {
    const calls: string[] = [];
    @Gateway('/notifications')
    class Notifications {
      @OnOpen
      open(): void {
        calls.push('open');
      }

      @OnMessage
      message(_connection: IWebSocketConnection, data: string | Uint8Array): void {
        calls.push(typeof data === 'string' ? data : 'binary');
      }

      @OnClose
      close(): void {
        calls.push('close');
      }
    }

    const recorded: RecordedGateway[] = [];
    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(CAPABILITIES.WEBSOCKET, websocketDouble(recorded));
    await DecoratorPlugin({ ingress: [Notifications] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await hook?.fn();

    expect(recorded).toHaveLength(1);
    expect(recorded[0].path).toBe('/notifications');
    const connection = websocketConnection();
    await recorded[0].handlers.onOpen?.(connection, {
      url: 'http://example.test/notifications',
      path: '/notifications',
      query: {},
      headers: new Headers(),
    });
    await recorded[0].handlers.onMessage?.(connection, 'notice');
    await recorded[0].handlers.onClose?.(connection, { code: 1000, reason: '' });
    expect(calls).toEqual(['open', 'notice', 'close']);
  });

  it('rejects an orphan gateway handler before resolving WebSocketPlugin', async () => {
    class OrphanedGateway {
      @OnOpen
      open(): void {}
    }

    const { ctx, lifecycleHooks } = createFakeContext();
    await DecoratorPlugin({ ingress: [OrphanedGateway] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await expect(hook?.fn()).rejects.toThrow(/WebSocket handlers but no @Gateway/);
  });

  it('refuses behavior decorators that do not match their handler category', async () => {
    class InvalidIngressBehavior {
      @Processor('email')
      @UsePipelineBehaviors({ handle: async (_request, next) => await next() })
      process(): void {}
    }

    class InvalidPipelineBehavior {
      @OnEvent('audit.recorded')
      @UseIngressBehaviors({ handle: async (_context, next) => await next() })
      process(): void {}
    }

    const first = createFakeContext();
    first.ctx.services.register(CAPABILITIES.QUEUE, queueDouble([]));
    await DecoratorPlugin({ ingress: [InvalidIngressBehavior] }).register(first.ctx);
    const firstHook = first.lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await expect(firstHook?.fn()).rejects.toThrow(/UsePipelineBehaviors.*not a command or query/);

    const second = createFakeContext();
    await DecoratorPlugin({ ingress: [InvalidPipelineBehavior] }).register(second.ctx);
    const secondHook = second.lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await expect(secondHook?.fn()).rejects.toThrow(/UseIngressBehaviors.*does not support/);
  });

  it.each([
    ['command', CommandHandler],
    ['query', QueryHandler],
  ])('refuses two handlers for one %s before anything registers', async (kind, decorator) => {
    class First {
      @decorator('do-thing')
      run(): void {}
    }
    class Second {
      @decorator('do-thing')
      handle(): void {}
    }
    const registered: string[] = [];
    const bus = { register: (type: string) => void registered.push(type) };
    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(CAPABILITIES.COMMAND_BUS, bus as never);
    ctx.services.register(CAPABILITIES.QUERY_BUS, bus as never);
    await DecoratorPlugin({ ingress: [First, Second] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await expect(hook?.fn()).rejects.toThrow(
      `First.run and Second.handle both handle the ${kind} "do-thing". ` +
        `A ${kind} has one handler: remove one of them, or give it another type.`,
    );
    expect(registered).toEqual([]);
  });

  it('accepts one name for a command and a query, and tells each behavior which it wraps', async () => {
    const kinds: (string | undefined)[] = [];
    const seen: IPipelineBehavior = {
      handle: (_request, next, kind) => {
        kinds.push(kind);
        return next();
      },
    };
    class Both {
      @CommandHandler('do-thing')
      @UsePipelineBehaviors(seen)
      command(): string {
        return 'changed';
      }
      @QueryHandler('do-thing')
      @UsePipelineBehaviors(seen)
      query(): string {
        return 'read';
      }
    }
    const handlers: { handle(request: CqrsRequest): unknown }[] = [];
    const bus = {
      register: (_type: string, handler: (typeof handlers)[0]) => void handlers.push(handler),
    };
    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(CAPABILITIES.COMMAND_BUS, bus as never);
    ctx.services.register(CAPABILITIES.QUERY_BUS, bus as never);
    await DecoratorPlugin({ ingress: [Both] }).register(ctx);
    await lifecycleHooks.find((candidate) => candidate.phase === 'onInit')?.fn();
    const request = { type: 'do-thing', data: {} };
    expect(await Promise.all(handlers.map((handler) => handler.handle(request)))).toEqual([
      'changed',
      'read',
    ]);
    expect(kinds).toEqual(['command', 'query']);
  });

  it('refuses multiple primary ingress decorators on one method', async () => {
    class Jobs {
      @Processor('email')
      @CommandHandler('send-email')
      process(): void {}
    }

    const { ctx, lifecycleHooks } = createFakeContext();
    await DecoratorPlugin({ ingress: [Jobs] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await expect(hook?.fn()).rejects.toThrow(
      /Jobs\.process has multiple primary ingress decorators \(command and queue\)/,
    );
  });

  it('refuses @UseGuards on an ingress handler instead of silently ignoring it', async () => {
    class Jobs {
      @Processor('email')
      @UseGuards(async (_ctx, next) => await next())
      process(): void {}
    }

    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(CAPABILITIES.QUEUE, queueDouble([]));
    await DecoratorPlugin({ ingress: [Jobs] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await expect(hook?.fn()).rejects.toThrow(/Jobs\.process.*UseGuards.*non-HTTP ingress/);
  });

  it('refuses class-level @UseGuards on an ingress class', async () => {
    @UseGuards(async (_ctx, next) => await next())
    class Jobs {
      @Processor('email')
      process(): void {}
    }

    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(CAPABILITIES.QUEUE, queueDouble([]));
    await DecoratorPlugin({ ingress: [Jobs] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    // No route metadata: the listing remedy is NOT offered — listing this
    // class in `controllers` would register no routes either.
    await expect(hook?.fn()).rejects.toThrow(
      'Jobs uses @UseGuards with non-HTTP ingress. Use @UseIngressBehaviors or @UsePipelineBehaviors for the handler kind instead.',
    );
  });

  it('refuses class-level @UseGuards inherited by an undecorated ingress subclass', async () => {
    @UseGuards(async (_ctx, next) => await next())
    class Jobs {
      @Processor('email')
      process(): void {}
    }
    class NightlyJobs extends Jobs {}

    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(CAPABILITIES.QUEUE, queueDouble([]));
    await DecoratorPlugin({ ingress: [NightlyJobs] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await expect(hook?.fn()).rejects.toThrow(
      /NightlyJobs \(declared on Jobs\) uses @UseGuards with non-HTTP ingress/,
    );
  });

  it('refuses method-level @UseMiddleware on an ingress handler instead of silently ignoring it', async () => {
    class Jobs {
      @Processor('email')
      @UseMiddleware(async (_ctx, next) => await next())
      process(): void {}
    }

    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(CAPABILITIES.QUEUE, queueDouble([]));
    await DecoratorPlugin({ ingress: [Jobs] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await expect(hook?.fn()).rejects.toThrow(/Jobs\.process.*UseMiddleware.*non-HTTP ingress/);
  });

  it('refuses class-level @UseMiddleware on an ingress class', async () => {
    @UseMiddleware(async (_ctx, next) => await next())
    class Jobs {
      @Processor('email')
      process(): void {}
    }

    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(CAPABILITIES.QUEUE, queueDouble([]));
    await DecoratorPlugin({ ingress: [Jobs] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await expect(hook?.fn()).rejects.toThrow(/Jobs uses @UseMiddleware with non-HTTP ingress/);
  });

  it('refuses class-level @UseGuards on an ingress-only class that carries route metadata', async () => {
    // The exemption keys on controller MEMBERSHIP, never on route metadata:
    // the class has a @Get method (so `getRoutesFor` is non-empty) but is
    // listed only in `ingress`, so its routes never register and the
    // class-level declaration enforces nothing.
    @Controller('/orphan')
    @UseGuards(async (_ctx, next) => await next())
    class Orphan {
      @Get('/')
      read(): { readonly ok: boolean } {
        return { ok: true };
      }

      @Processor('orphan-job')
      process(): void {}
    }

    const recorded: RecordedProcessor[] = [];
    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(CAPABILITIES.QUEUE, queueDouble(recorded));
    await DecoratorPlugin({ ingress: [Orphan] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await expect(hook?.fn()).rejects.toThrow(/Orphan uses @UseGuards with non-HTTP ingress/);
    // The class carries route metadata, so the refusal also names the real
    // remedy: listing it in `controllers` registers the routes — and with them
    // the declaration.
    await expect(hook?.fn()).rejects.toThrow(
      /or list the class in `controllers` so its routes, and with them the declaration, register/,
    );
    expect(recorded).toHaveLength(0);
  });

  it('refuses the after-idempotency band on an ingress handler', async () => {
    class Jobs {
      @Processor('email')
      @UseMiddleware(async (_ctx, next) => await next(), { position: 'after-idempotency' })
      process(): void {}
    }

    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(CAPABILITIES.QUEUE, queueDouble([]));
    await DecoratorPlugin({ ingress: [Jobs] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await expect(hook?.fn()).rejects.toThrow(/Jobs\.process.*UseMiddleware.*non-HTTP ingress/);
  });

  it('does not refuse an interceptor on an ingress handler: the refusal names the middleware bands only', async () => {
    // The handler carries method metadata but no guards and no middleware, so
    // the refusal walks past both bands and the processor registers.
    class Jobs {
      @Processor('email')
      @UseInterceptors(async (_ctx, next) => await next())
      process(): void {}
    }

    const recorded: RecordedProcessor[] = [];
    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(CAPABILITIES.QUEUE, queueDouble(recorded));
    await DecoratorPlugin({ ingress: [Jobs] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await hook?.fn();
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.name).toBe('email');
  });

  it('warns once when a fanOut subscription is not confirmed by the broker', async () => {
    const recorded: RecordedSubscribe[] = [];
    const { logger, warns } = recordingLogger();
    const { ctx, lifecycleHooks } = createFakeContext({ logger });
    ctx.services.register(
      CAPABILITIES.MESSAGING,
      brokerDouble(recorded, (topic, options) =>
        options?.fanOut === true && topic === 'orders'
          ? { fanOut: true, unsubscribe: () => Promise.resolve() }
          : { unsubscribe: () => Promise.resolve() },
      ),
    );
    class Orders {
      @Subscribe('orders', { fanOut: true })
      onOrder(): void {}

      @Subscribe('invoices', { fanOut: true })
      onInvoice(): void {}

      @Subscribe('audit')
      onAudit(): void {}
    }

    await DecoratorPlugin({ ingress: [Orders] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await hook?.fn();

    expect(recorded.map((entry) => entry.topic)).toEqual(['orders', 'invoices', 'audit']);
    expect(warns).toHaveLength(1);
    expect(warns[0].message).toBe('@Subscribe fanOut subscription was not confirmed by the broker');
    expect(warns[0].meta).toEqual({
      topic: 'invoices',
      handler: 'Orders.onInvoice',
    });
  });

  it('completes registration when the fan-out warning throws', async () => {
    // A logger whose `warn` throws must not abort the `onInit` hook: the
    // subscription is already established, and diagnostics cannot change
    // subscription startup (the declarative path wraps its warn the same way).
    const throwingLogger: ILogger = {
      level: 'debug',
      fatal: () => {},
      error: () => {},
      warn: () => {
        throw new Error('logger is broken');
      },
      info: () => {},
      debug: () => {},
      trace: () => {},
      child: () => throwingLogger,
    };
    const recorded: RecordedSubscribe[] = [];
    const { ctx, lifecycleHooks } = createFakeContext({ logger: throwingLogger });
    ctx.services.register(
      CAPABILITIES.MESSAGING,
      brokerDouble(recorded, () => ({ unsubscribe: () => Promise.resolve() })),
    );
    class Orders {
      @Subscribe('orders', { fanOut: true })
      onOrder(): void {}
    }

    await DecoratorPlugin({ ingress: [Orders] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await hook?.fn();

    expect(recorded.map((entry) => entry.topic)).toEqual(['orders']);
  });

  it('registers a @SubscribeBatch method with its options and delivers the batch to it', async () => {
    const received: number[] = [];
    class Ingest {
      @SubscribeBatch('ingest.events', { maxSize: 25, queue: 'ingest-workers' })
      handle(messages: readonly { readonly message: { readonly id: number } }[]): void {
        for (const entry of messages) {
          received.push(entry.message.id);
        }
      }
    }

    const recorded: RecordedBatch[] = [];
    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(CAPABILITIES.MESSAGING, batchBrokerDouble([], recorded));
    await DecoratorPlugin({ ingress: [Ingest] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await hook?.fn();

    expect(recorded).toHaveLength(1);
    expect(recorded[0].topic).toBe('ingest.events');
    expect(recorded[0].options).toEqual({ maxSize: 25, queue: 'ingest-workers' });
    await recorded[0].handler([
      { message: { id: 1 }, metadata: { topic: 'ingest.events' } },
      { message: { id: 2 }, metadata: { topic: 'ingest.events' } },
    ]);
    expect(received).toEqual([1, 2]);
  });

  it('refuses @SubscribeBatch when the configured broker has no subscribeBatch', async () => {
    class Ingest {
      @SubscribeBatch('ingest.events')
      handle(_messages: readonly unknown[]): void {}
    }

    // `brokerDouble` implements only the per-message `subscribe`.
    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(
      CAPABILITIES.MESSAGING,
      brokerDouble([], () => ({ unsubscribe: () => Promise.resolve() })),
    );
    await DecoratorPlugin({ ingress: [Ingest] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await expect(hook?.fn()).rejects.toBeInstanceOf(BatchConsumptionUnsupportedError);
    await expect(hook?.fn()).rejects.toThrow(
      "The configured broker does not implement subscribeBatch, which Ingest.handle (@SubscribeBatch 'ingest.events') needs; subscribe per message instead",
    );
    await expect(hook?.fn()).rejects.not.toThrow('subscribeBatch; subscribe per message instead');
  });

  it('refuses @UseIngressBehaviors on a @Respond method with an Error naming the kind', async () => {
    class Pricing {
      @Respond('pricing.behaved')
      @UseIngressBehaviors({ handle: async (_context, next) => await next() })
      quote(): void {}
    }

    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(
      CAPABILITIES.MESSAGING,
      brokerDouble([], () => ({ unsubscribe: () => Promise.resolve() })),
    );
    await DecoratorPlugin({ ingress: [Pricing] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    if (hook === undefined) throw new Error('onInit hook was not registered.');
    const run: Promise<void> = Promise.resolve(hook.fn());
    await expect(run).rejects.toThrow(
      'Pricing.quote uses @UseIngressBehaviors, but its decorated ingress does not support IIngressBehavior. No ingress behaviours run on a responder',
    );
    const failure: unknown = await run.catch((error: unknown) => error);
    expect((failure as Error).name).toBe('Error');
  });

  it('refuses @UseIngressBehaviors on a @CommandHandler with an Error and the CQRS advice', async () => {
    class Emails {
      @CommandHandler('send-email')
      @UseIngressBehaviors({ handle: async (_context, next) => await next() })
      send(): void {}
    }

    const { ctx, lifecycleHooks } = createFakeContext();
    await DecoratorPlugin({ ingress: [Emails] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    if (hook === undefined) throw new Error('onInit hook was not registered.');
    const run: Promise<void> = Promise.resolve(hook.fn());
    await expect(run).rejects.toThrow(
      'Emails.send uses @UseIngressBehaviors, but its decorated ingress does not support IIngressBehavior. Use @UsePipelineBehaviors only on CQRS handlers.',
    );
    const failure: unknown = await run.catch((error: unknown) => error);
    expect((failure as Error).name).toBe('Error');
  });

  it('warns when a @SubscribeBatch fanOut subscription is not confirmed by the broker', async () => {
    class Ingest {
      @SubscribeBatch('orders', { fanOut: true })
      handle(_messages: readonly unknown[]): void {}
    }

    const { logger, warns } = recordingLogger();
    const { ctx, lifecycleHooks } = createFakeContext({ logger });
    // batchBrokerDouble's subscribeBatch confirms no fanOut.
    ctx.services.register(CAPABILITIES.MESSAGING, batchBrokerDouble([], []));
    await DecoratorPlugin({ ingress: [Ingest] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await hook?.fn();

    expect(warns).toHaveLength(1);
    expect(warns[0].message).toBe(
      '@SubscribeBatch fanOut subscription was not confirmed by the broker',
    );
    expect(warns[0].meta).toEqual({ topic: 'orders', handler: 'Ingest.handle' });
  });

  it('warns when a @Subscription fanOut subscription is not confirmed by the broker', async () => {
    class Orders {
      @Subscription()
      onOrder(): {
        readonly topic: string;
        readonly handler: () => void;
        readonly options: { readonly fanOut: true };
      } {
        return {
          topic: 'orders',
          handler: () => {},
          options: { fanOut: true },
        };
      }
    }

    const { logger, warns } = recordingLogger();
    const { ctx, lifecycleHooks } = createFakeContext({ logger });
    ctx.services.register(
      CAPABILITIES.MESSAGING,
      brokerDouble([], () => ({ unsubscribe: () => Promise.resolve() })),
    );
    await DecoratorPlugin({ ingress: [Orders] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await hook?.fn();

    expect(warns).toHaveLength(1);
    expect(warns[0].message).toBe(
      '@Subscription fanOut subscription was not confirmed by the broker',
    );
    expect(warns[0].meta).toEqual({ topic: 'orders', handler: 'Orders.onOrder' });
  });

  it('resolves a @Subscription factory through resolveRegistryEntry, naming the class and method', async () => {
    const boom = new Error('inbox is not configured');
    class Consumers {
      @Subscription()
      orders(): unknown {
        return () => {
          throw boom;
        };
      }
    }

    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(
      CAPABILITIES.MESSAGING,
      brokerDouble([], () => ({ unsubscribe: () => Promise.resolve() })),
    );
    await DecoratorPlugin({ ingress: [Consumers] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    if (hook === undefined) throw new Error('onInit hook was not registered.');
    const failure: unknown = await Promise.resolve(hook.fn()).catch((error: unknown) => error);
    expect((failure as Error).message).toBe(
      'Failed to resolve Consumers.orders (@Subscription): inbox is not configured',
    );
    expect((failure as { readonly cause?: unknown }).cause).toBe(boom);
  });

  it('refuses an inbox-form @Subscription factory when no inbox is configured', async () => {
    const peopleHired = defineIntegrationEvent<{ readonly personId: string }>({
      type: 'people.hired',
      version: 1,
      topic: 'people.hired.v1',
      parse: (value) => value as { readonly personId: string },
    });
    class Consumers {
      @Subscription()
      orders(): unknown {
        return onIntegrationEvent(peopleHired, async () => {}, {
          inbox: { consumer: 'decorator-ingress' },
        });
      }
    }

    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(
      CAPABILITIES.MESSAGING,
      brokerDouble([], () => ({ unsubscribe: () => Promise.resolve() })),
    );
    await DecoratorPlugin({ ingress: [Consumers] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    if (hook === undefined) throw new Error('onInit hook was not registered.');
    const failure: unknown = await Promise.resolve(hook.fn()).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/Consumers\.orders \(@Subscription\)/);
    expect((failure as { readonly cause?: unknown }).cause).toBeInstanceOf(InboxNotConfiguredError);
  });

  it('refuses @SubscribeBatch bounds in the pre-pass, before any subscription goes live', async () => {
    class Mixed {
      @Subscribe('orders')
      onOrder(): void {}

      @SubscribeBatch('ingest.invalid', { maxSize: 0 })
      handle(_messages: readonly unknown[]): void {}
    }

    const recorded: RecordedSubscribe[] = [];
    const batches: RecordedBatch[] = [];
    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(CAPABILITIES.MESSAGING, batchBrokerDouble(recorded, batches));
    await DecoratorPlugin({ ingress: [Mixed] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    const failure: unknown = await Promise.resolve(hook?.fn()).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(RangeError);
    expect((failure as RangeError).message).toBe(
      'Mixed.handle (@SubscribeBatch): batch subscribe options maxSize must be a whole number from 1 to 1000; received a number',
    );
    expect((failure as { readonly cause?: unknown }).cause).toBeInstanceOf(RangeError);
    // The valid @Subscribe never went live: the refusal is decided before the
    // registration loop reaches any subscription.
    expect(recorded).toHaveLength(0);
    expect(batches).toHaveLength(0);
  });

  it('refuses a blank @Respond topic', async () => {
    class Pricing {
      @Respond('   ')
      quote(): void {}
    }

    const { ctx, lifecycleHooks } = createFakeContext();
    await DecoratorPlugin({ ingress: [Pricing] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await expect(hook?.fn()).rejects.toThrow(/Pricing\.quote declares a blank @Respond topic/);
  });

  it('refuses a blank @SubscribeBatch topic', async () => {
    class Ingest {
      @SubscribeBatch('  ')
      handle(_messages: readonly unknown[]): void {}
    }

    const { ctx, lifecycleHooks } = createFakeContext();
    await DecoratorPlugin({ ingress: [Ingest] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await expect(hook?.fn()).rejects.toThrow(
      /Ingest\.handle declares a blank @SubscribeBatch topic/,
    );
  });

  it('refuses a @Subscription whose produced topic is blank', async () => {
    class Orders {
      @Subscription()
      onOrder(): { readonly topic: string; readonly handler: () => void } {
        return { topic: '   ', handler: () => {} };
      }
    }

    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(
      CAPABILITIES.MESSAGING,
      brokerDouble([], () => ({ unsubscribe: () => Promise.resolve() })),
    );
    await DecoratorPlugin({ ingress: [Orders] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    if (hook === undefined) throw new Error('onInit hook was not registered.');
    const failure: unknown = await Promise.resolve(hook.fn()).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(TypeError);
    expect((failure as TypeError).message).toMatch(/Orders\.onOrder/);
  });

  it('carries the subscription consumer on the messaging-batch envelope', async () => {
    const consumers: (string | undefined)[] = [];
    class Ingest {
      @SubscribeBatch('ingest.events', { queue: 'ingest-workers' })
      @UseIngressBehaviors({
        handle: (context, next) => {
          consumers.push(context.consumer);
          return next();
        },
      })
      handle(_messages: readonly unknown[]): void {}
    }

    const recorded: RecordedBatch[] = [];
    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(CAPABILITIES.MESSAGING, batchBrokerDouble([], recorded));
    await DecoratorPlugin({ ingress: [Ingest] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await hook?.fn();
    await recorded[0].handler([{ message: { id: 1 }, metadata: { topic: 'ingest.events' } }]);
    expect(consumers).toEqual(['ingest-workers']);
  });

  it('mints a per-subscription consumer for a queue-less @SubscribeBatch', async () => {
    const consumers: (string | undefined)[] = [];
    class Ingest {
      @SubscribeBatch('ingest.one')
      @UseIngressBehaviors({
        handle: (context, next) => {
          consumers.push(context.consumer);
          return next();
        },
      })
      handleOne(_messages: readonly unknown[]): void {}

      @SubscribeBatch('ingest.two')
      @UseIngressBehaviors({
        handle: (context, next) => {
          consumers.push(context.consumer);
          return next();
        },
      })
      handleTwo(_messages: readonly unknown[]): void {}
    }

    const recorded: RecordedBatch[] = [];
    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(CAPABILITIES.MESSAGING, batchBrokerDouble([], recorded));
    await DecoratorPlugin({ ingress: [Ingest] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await hook?.fn();
    expect(recorded).toHaveLength(2);
    await recorded[0].handler([{ message: { id: 1 }, metadata: { topic: 'ingest.one' } }]);
    await recorded[1].handler([{ message: { id: 2 }, metadata: { topic: 'ingest.two' } }]);
    expect(consumers).toHaveLength(2);
    for (const consumer of consumers) {
      expect(consumer).toMatch(/^subscription:.+:[0-9]+$/);
    }
    // Two queue-less subscribers never share an id — the property the formula
    // exists for.
    expect(consumers[0]).not.toBe(consumers[1]);
  });

  it('refuses a later class BEFORE an earlier class subscribes, for each static refusal', async () => {
    // Every variant refuses on decorator metadata or the capability table
    // alone, in the pre-pass; A is always a valid ingress handler on a
    // provider EVERY row registers, so it must never go live. `batchCapable`
    // cases wire a broker WITH subscribeBatch, so the `batches` recorder
    // could record if the refusal fired too late; `absent` removes one
    // provider for the row, so the missing-provider rows can pin their
    // message while A keeps ITS provider.
    const cases: readonly {
      readonly name: string;
      readonly build: () => Constructor;
      readonly message: RegExp;
      readonly batchCapable?: boolean;
      readonly absent?:
        'messaging' | 'queue' | 'scheduler' | 'events' | 'cqrs' | 'websocket' | 'grpc';
      readonly early?: 'processor' | 'cron';
    }[] = [
      {
        name: 'blank topic',
        message: /Later\.handle declares a blank @SubscribeBatch topic/,
        batchCapable: true,
        build: () => {
          class Later {
            @SubscribeBatch('   ')
            handle(_messages: readonly unknown[]): void {}
          }
          return Later;
        },
      },
      {
        name: 'batch bounds',
        message: /Later\.handle \(@SubscribeBatch\): batch subscribe options maxSize/,
        batchCapable: true,
        build: () => {
          class Later {
            @SubscribeBatch('ingest', { maxSize: 0 })
            handle(_messages: readonly unknown[]): void {}
          }
          return Later;
        },
      },
      {
        name: 'fanOut with queue',
        message: /Later\.handle \(@SubscribeBatch\) declares fanOut and queue together/,
        batchCapable: true,
        build: () => {
          class Later {
            @SubscribeBatch('ingest', { fanOut: true, queue: 'workers' })
            handle(_messages: readonly unknown[]): void {}
          }
          return Later;
        },
      },
      {
        name: 'missing subscribeBatch',
        message: /The configured broker does not implement subscribeBatch/,
        build: () => {
          class Later {
            @SubscribeBatch('ingest')
            handle(_messages: readonly unknown[]): void {}
          }
          return Later;
        },
      },
      {
        name: 'no messaging provider (batch)',
        message:
          /Later\.handle is decorated for non-HTTP ingress, but MessagingPlugin is not registered/,
        absent: 'messaging',
        build: () => {
          class Later {
            @SubscribeBatch('ingest')
            handle(_messages: readonly unknown[]): void {}
          }
          return Later;
        },
      },
      {
        name: 'no messaging provider (@Subscribe)',
        message:
          /Orders\.onOrder is decorated for non-HTTP ingress, but MessagingPlugin is not registered/,
        absent: 'messaging',
        build: () => {
          class Orders {
            @Subscribe('orders')
            onOrder(): void {}
          }
          return Orders;
        },
      },
      {
        name: 'no messaging provider (@Respond)',
        message:
          /Orders\.quote is decorated for non-HTTP ingress, but MessagingPlugin is not registered/,
        absent: 'messaging',
        build: () => {
          class Orders {
            @Respond('pricing.quote')
            quote(): void {}
          }
          return Orders;
        },
      },
      {
        name: 'no messaging provider (@Subscription)',
        message:
          /Orders\.onOrder is decorated for non-HTTP ingress, but MessagingPlugin is not registered/,
        absent: 'messaging',
        build: () => {
          class Orders {
            @Subscription()
            onOrder(): unknown {
              return { topic: 'orders', handler: () => {} };
            }
          }
          return Orders;
        },
      },
      {
        name: 'multiple primary ingresses',
        message:
          /Later\.handle has multiple primary ingress decorators \(messaging and messaging-respond\)/,
        batchCapable: true,
        build: () => {
          class Later {
            @Respond('q')
            @Subscribe('q')
            handle(): void {}
          }
          return Later;
        },
      },
      {
        name: 'HTTP guards on non-HTTP ingress',
        message: /Later\.handle uses @UseGuards with non-HTTP ingress/,
        batchCapable: true,
        build: () => {
          class Later {
            @Subscribe('orders')
            @UseGuards(async (_ctx, next) => await next())
            handle(): void {}
          }
          return Later;
        },
      },
      {
        name: 'unsupported behaviour kind',
        message:
          /Later\.handle uses @UseIngressBehaviors, but its decorated ingress does not support IIngressBehavior/,
        batchCapable: true,
        build: () => {
          class Later {
            @Respond('q')
            @UseIngressBehaviors({ handle: async (_context, next) => await next() })
            handle(): void {}
          }
          return Later;
        },
      },
      {
        name: 'pipeline behaviours on a queue handler',
        message: /Later\.handle uses @UsePipelineBehaviors, but it is not a command or query/,
        batchCapable: true,
        build: () => {
          class Later {
            @Processor('email')
            @UsePipelineBehaviors({ handle: async (_request, next) => await next() })
            handle(): void {}
          }
          return Later;
        },
      },
      {
        name: 'job event without a processor',
        message: /Later\.onDone is decorated with @OnJobEvent, but the class has no @Processor/,
        batchCapable: true,
        build: () => {
          class Later {
            @OnJobEvent('completed')
            onDone(_job: IJob, _result: unknown): void {}

            @Subscribe('orders')
            handle(): void {}
          }
          return Later;
        },
      },
      {
        name: 'gateway handler without @Gateway',
        message: /Later has WebSocket handlers but no @Gateway\(path\) declaration/,
        batchCapable: true,
        build: () => {
          class Later {
            @OnOpen
            open(): void {}
          }
          return Later;
        },
      },
      {
        name: 'empty gateway event name',
        message:
          /Later declares @OnMessage\(''\) on handle; an event name must be a non-empty string/,
        batchCapable: true,
        build: () => {
          @Gateway('/notifications')
          class Later {
            @OnMessage('')
            handle(): void {}
          }
          return Later;
        },
      },
      {
        name: 'throwing behaviour factory',
        message: /Failed to resolve Later\.handle \(@UseIngressBehaviors\): no tenant service/,
        batchCapable: true,
        build: () => {
          class Later {
            @Subscribe('orders')
            @UseIngressBehaviors(() => {
              throw new Error('no tenant service');
            })
            handle(): void {}
          }
          return Later;
        },
      },
      {
        name: 'missing queue provider',
        message:
          /Later\.handle is decorated for non-HTTP ingress, but QueuePlugin is not registered/,
        absent: 'queue',
        early: 'cron',
        build: () => {
          class Later {
            @Processor('email')
            handle(): void {}
          }
          return Later;
        },
      },
      {
        name: 'missing scheduler provider',
        message:
          /Later\.purge is decorated for non-HTTP ingress, but SchedulerPlugin is not registered/,
        absent: 'scheduler',
        build: () => {
          class Later {
            @Cron('0 * * * *')
            purge(): void {}
          }
          return Later;
        },
      },
      {
        name: 'missing events provider',
        message:
          /Later\.onAudit is decorated for non-HTTP ingress, but EventsPlugin is not registered/,
        absent: 'events',
        build: () => {
          class Later {
            @OnEvent('audit.recorded')
            onAudit(): void {}
          }
          return Later;
        },
      },
      {
        name: 'missing cqrs provider',
        message:
          /Later\.handle is decorated for non-HTTP ingress, but CqrsPlugin is not registered/,
        absent: 'cqrs',
        build: () => {
          class Later {
            @CommandHandler('do-thing')
            handle(): void {}
          }
          return Later;
        },
      },
      {
        name: 'missing websocket provider',
        message:
          /Later\.gateway is decorated for non-HTTP ingress, but WebSocketPlugin is not registered/,
        absent: 'websocket',
        build: () => {
          @Gateway('/notifications')
          class Later {
            @OnMessage('chat.a')
            handle(): void {}
          }
          return Later;
        },
      },
      {
        name: 'missing grpc provider',
        message:
          /Later\.handle is decorated for non-HTTP ingress, but GrpcPlugin is not registered/,
        absent: 'grpc',
        build: () => {
          @GrpcService({ typeName: 'test.Svc', method: {} })
          class Later {
            @GrpcMethod('Say')
            handle(): void {}
          }
          return Later;
        },
      },
      {
        name: 'processor option conflicts with @OnJobEvent',
        message:
          /Later\.handle passes onCompleted in its @Processor options and Later\.onDone declares @OnJobEvent\('completed'\)/,
        batchCapable: true,
        build: () => {
          class Later {
            @Processor('email', { onCompleted: () => {} })
            handle(): void {}

            @OnJobEvent('completed', 'email')
            onDone(_job: IJob, _result: unknown): void {}
          }
          return Later;
        },
      },
    ];
    for (const {
      name,
      message,
      build,
      batchCapable = false,
      absent,
      early = 'processor',
    } of cases) {
      metadataStore.clear();
      // A sits on a provider every row registers (queue, unless the row
      // removes IT — the queue row puts A on the scheduler instead), so a
      // later class's refusal — never A's own missing provider — is what
      // fires.
      const processors: RecordedProcessor[] = [];
      const schedules: RecordedSchedule[] = [];
      const recorded: RecordedSubscribe[] = [];
      const batches: RecordedBatch[] = [];
      const { ctx, lifecycleHooks } = createFakeContext();
      if (absent !== 'queue') {
        ctx.services.register(CAPABILITIES.QUEUE, queueDouble(processors));
      }
      if (absent !== 'scheduler') {
        ctx.services.register(CAPABILITIES.SCHEDULER, schedulerDouble(schedules));
      }
      if (absent !== 'events') {
        ctx.services.register(CAPABILITIES.EVENTS, eventsDouble());
      }
      if (absent !== 'cqrs') {
        ctx.services.register(CAPABILITIES.COMMAND_BUS, commandBusDouble());
        ctx.services.register(CAPABILITIES.QUERY_BUS, queryBusDouble());
      }
      if (absent !== 'websocket') {
        ctx.services.register(CAPABILITIES.WEBSOCKET, websocketDouble([]));
      }
      if (absent !== 'grpc') {
        ctx.services.register(CAPABILITIES.GRPC, grpcDouble());
      }
      if (absent !== 'messaging') {
        // A broker WITH subscribeBatch wherever the refusal is not itself the
        // missing method, so both recorders could record if the refusal fired
        // after A's registration; the missing-subscribeBatch case alone wires
        // the per-message-only double.
        ctx.services.register(
          CAPABILITIES.MESSAGING,
          batchCapable
            ? batchBrokerDouble(recorded, batches)
            : brokerDouble(recorded, () => ({ unsubscribe: () => Promise.resolve() })),
        );
      }
      const buildEarly = (): Constructor => {
        if (early === 'cron') {
          class Early {
            @Cron('0 * * * *')
            cron(): void {}
          }
          return Early;
        }
        class Early {
          @Processor('email')
          process(): void {}
        }
        return Early;
      };
      await DecoratorPlugin({ ingress: [buildEarly(), build()] }).register(ctx);
      const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
      const outcome: unknown = await Promise.resolve(hook?.fn()).catch((error: unknown) => error);
      if (!(outcome instanceof Error) || !message.test(outcome.message)) {
        throw new Error(
          `case '${name}' did not refuse with ${String(message)}: ${
            outcome instanceof Error ? outcome.message : String(outcome)
          }`,
        );
      }
      // Nothing of A's went live: no subscription, no batch, no queue
      // processor, no scheduled job.
      expect(recorded, `A subscribed before B was refused (${name})`).toHaveLength(0);
      expect(batches, `a batch subscribed before B was refused (${name})`).toHaveLength(0);
      expect(processors, `A processed before B was refused (${name})`).toHaveLength(0);
      expect(schedules, `A scheduled before B was refused (${name})`).toHaveLength(0);
    }
    metadataStore.clear();
  });

  it('refuses a blank @Subscribe topic', async () => {
    class Subscribers {
      @Subscribe('  ')
      handle(): void {}
    }

    const { ctx, lifecycleHooks } = createFakeContext();
    await DecoratorPlugin({ ingress: [Subscribers] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await expect(hook?.fn()).rejects.toThrow(
      /Subscribers\.handle declares a blank @Subscribe topic/,
    );
  });

  it('resolves each gateway method behaviour factory once across two @OnMessage events', async () => {
    let factoryCalls = 0;
    const seen: string[] = [];
    const counting = (): IIngressBehavior => ({
      handle: (context: IngressContext, next: () => Promise<void>): Promise<void> => {
        seen.push(context.name);
        return next();
      },
    });
    @Gateway('/chat')
    class Chat {
      @OnMessage('chat.a')
      @UseIngressBehaviors((() => {
        factoryCalls += 1;
        return counting();
      }) as unknown as IIngressBehavior)
      handleA(_connection: IWebSocketConnection, _data: string): void {}

      @OnMessage('chat.b')
      @UseIngressBehaviors((() => {
        factoryCalls += 1;
        return counting();
      }) as unknown as IIngressBehavior)
      handleB(_connection: IWebSocketConnection, _data: string): void {}
    }

    const recorded: RecordedGateway[] = [];
    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(CAPABILITIES.WEBSOCKET, websocketDouble(recorded));
    await DecoratorPlugin({ ingress: [Chat] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await hook?.fn();

    // Two methods, two events: each method's factory ran exactly ONCE (two
    // calls in all, not one per registered event), and the resolved behaviour
    // is live on its event's dispatch.
    expect(factoryCalls).toBe(2);
    await recorded[0].handlers.events?.['chat.b']?.(websocketConnection(), 'hello');
    // The websocket envelope's name is `<gateway path>#<event>`.
    expect(seen).toEqual(['/chat#chat.b']);
  });

  it('resolves one factory once when ONE method carries two @OnMessage events', async () => {
    let factoryCalls = 0;
    @Gateway('/chat')
    class Chat {
      @OnMessage('chat.one')
      @OnMessage('chat.two')
      @UseIngressBehaviors((() => {
        factoryCalls += 1;
        return { handle: (_c: unknown, next: () => Promise<void>) => next() };
      }) as unknown as IIngressBehavior)
      handle(_connection: IWebSocketConnection, _data: string): void {}
    }

    const recorded: RecordedGateway[] = [];
    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(CAPABILITIES.WEBSOCKET, websocketDouble(recorded));
    await DecoratorPlugin({ ingress: [Chat] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await hook?.fn();

    // One method, two registered events: the factory resolved ONCE, not once
    // per event.
    expect(factoryCalls).toBe(1);
    expect(recorded[0].handlers.events?.['chat.one']).toBeTypeOf('function');
    expect(recorded[0].handlers.events?.['chat.two']).toBeTypeOf('function');
  });

  it('gives a queued @Subscribe the queue as its consumer', async () => {
    const consumers: (string | undefined)[] = [];
    class Orders {
      @Subscribe('orders.queued', { queue: 'order-workers' })
      @UseIngressBehaviors({
        handle: (context, next) => {
          consumers.push(context.consumer);
          return next();
        },
      })
      handle(_message: unknown): void {}
    }

    let wrapped: MessageHandler | undefined;
    const broker: IMessageBroker = {
      ...brokerDouble([], () => ({ unsubscribe: () => Promise.resolve() })),
      subscribe<T>(
        _topic: string,
        handler: MessageHandler<T>,
        _options?: SubscribeOptions,
      ): Promise<ISubscription> {
        wrapped = handler as MessageHandler;
        return Promise.resolve({ unsubscribe: () => Promise.resolve() });
      },
    };
    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(CAPABILITIES.MESSAGING, broker);
    await DecoratorPlugin({ ingress: [Orders] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await hook?.fn();
    if (wrapped === undefined) throw new Error('no subscription was registered.');
    // A delivery through the registered wrapper sees the QUEUE as the
    // consumer — the identity per-consumer state keys on.
    await wrapped({ id: 'o-1' }, { topic: 'orders.queued' });
    expect(consumers).toEqual(['order-workers']);
  });

  it('labels a throwing @UseIngressBehaviors factory with the class and method', async () => {
    const boom = new Error('no tenant service');
    class Orders {
      @Subscribe('orders.tenant')
      @UseIngressBehaviors(() => {
        throw boom;
      })
      handle(): void {}
    }

    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(
      CAPABILITIES.MESSAGING,
      brokerDouble([], () => ({ unsubscribe: () => Promise.resolve() })),
    );
    await DecoratorPlugin({ ingress: [Orders] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    const failure: unknown = await Promise.resolve(hook?.fn()).catch((error: unknown) => error);
    expect((failure as Error).message).toBe(
      'Failed to resolve Orders.handle (@UseIngressBehaviors): no tenant service',
    );
    expect((failure as { readonly cause?: unknown }).cause).toBe(boom);
  });

  it('labels a throw from the @Subscription method itself', async () => {
    const boom = new Error('registry is not ready');
    class Consumers {
      @Subscription()
      orders(): unknown {
        throw boom;
      }
    }

    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(
      CAPABILITIES.MESSAGING,
      brokerDouble([], () => ({ unsubscribe: () => Promise.resolve() })),
    );
    await DecoratorPlugin({ ingress: [Consumers] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    const failure: unknown = await Promise.resolve(hook?.fn()).catch((error: unknown) => error);
    expect((failure as Error).message).toBe(
      'Failed to resolve Consumers.orders (@Subscription): registry is not ready',
    );
    expect((failure as { readonly cause?: unknown }).cause).toBe(boom);
  });

  it('labels an async @Subscription factory rejection', async () => {
    const boom = new Error('inbox store rejected');
    class Consumers {
      @Subscription()
      orders(): unknown {
        // The factory REJECTS rather than throwing synchronously — the case
        // `resolveRegistryEntry`'s synchronous try/catch does not see.
        return async () => {
          await Promise.resolve();
          throw boom;
        };
      }
    }

    const { ctx, lifecycleHooks } = createFakeContext();
    ctx.services.register(
      CAPABILITIES.MESSAGING,
      brokerDouble([], () => ({ unsubscribe: () => Promise.resolve() })),
    );
    await DecoratorPlugin({ ingress: [Consumers] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    const failure: unknown = await Promise.resolve(hook?.fn()).catch((error: unknown) => error);
    expect((failure as Error).message).toBe(
      'Failed to resolve Consumers.orders (@Subscription): inbox store rejected',
    );
    expect((failure as { readonly cause?: unknown }).cause).toBe(boom);
  });

  it('advises the supported kinds when @UseIngressBehaviors sits on an @OnEvent method', async () => {
    class Auditors {
      @OnEvent('audit.recorded')
      @UseIngressBehaviors({ handle: async (_context, next) => await next() })
      onAudit(): void {}
    }

    const { ctx, lifecycleHooks } = createFakeContext();
    await DecoratorPlugin({ ingress: [Auditors] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await expect(hook?.fn()).rejects.toThrow(
      /Auditors\.onAudit uses @UseIngressBehaviors, but its decorated ingress does not support IIngressBehavior\. It applies to queue, scheduler, @Subscribe\/@SubscribeBatch, and gateway handlers\./,
    );
  });

  it('advises the supported kinds when no primary ingress is declared', async () => {
    class Stranded {
      @UseIngressBehaviors({ handle: async (_context, next) => await next() })
      handle(): void {}
    }

    const { ctx, lifecycleHooks } = createFakeContext();
    await DecoratorPlugin({ ingress: [Stranded] }).register(ctx);
    const hook = lifecycleHooks.find((candidate) => candidate.phase === 'onInit');
    await expect(hook?.fn()).rejects.toThrow(
      /Stranded\.handle uses @UseIngressBehaviors, but its decorated ingress does not support IIngressBehavior\. It applies to queue, scheduler, @Subscribe\/@SubscribeBatch, and gateway handlers\./,
    );
  });
});
