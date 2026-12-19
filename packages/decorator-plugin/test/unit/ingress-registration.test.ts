import type { ContainerToken } from '@setu-ts/common';
import { beforeEach, describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type {
  IContainer,
  IJob,
  ILogger,
  IMessageBroker,
  IQueue,
  IScheduler,
  ISubscription,
  IWebSocketConnection,
  IWebSocketService,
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
  OnMessage,
  OnOpen,
  Processor,
  Subscribe,
  UseIngressBehaviors,
  UsePipelineBehaviors,
} from '../../src/decorators/ingress.ts';
import { Injectable } from '../../src/decorators/injection.ts';
import { UseGuards, UseInterceptors, UseMiddleware } from '../../src/decorators/pipeline.ts';
import { DecoratorPlugin } from '../../src/plugin/decorator-plugin.ts';
import { metadataStore } from '../../src/metadata/metadata-store.ts';
import { createFakeContext } from '../fixtures/fake-context.ts';

interface RecordedProcessor {
  readonly name: string;
  readonly processor: unknown;
  readonly options: ProcessOptions | undefined;
}

function queueDouble(recorded: RecordedProcessor[]): IQueue {
  return {
    add: () => Promise.resolve('job-id'),
    addRecurring: async () => {},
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
      };
    },
    peek() {
      return undefined;
    },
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
});
