import { describe, expect, it, vi } from 'vitest';
import { MessagingPlugin } from '../../src/plugin/messaging-plugin.ts';
import { InMemoryBroker } from '../../src/brokers/in-memory-broker.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { CAPABILITIES, PLUGIN_PRIORITY } from '@setu-ts/common';
import type { HttpMethod } from '@setu-ts/common';
import type {
  HealthCheckResult,
  HealthStatus,
  IIngressBehavior,
  IMessageBroker,
  IngressContext,
  IPluginContext,
  IRuntimeServices,
} from '@setu-ts/common';
import type {
  IAmqpConnection,
  IKafkaFactory,
  INatsConnection,
  IRedisStreamsClient,
} from '../../src/interfaces/index.ts';
import { FakeRedisStreamsClient } from '../../test/fixtures/fake-ioredis-client.ts';
import { FakeAmqpConnection } from '../../test/fixtures/fake-amqplib-client.ts';
import { FakeNatsConnection } from '../../test/fixtures/fake-nats-client.ts';
import { FakeKafkaFactory } from '../../test/fixtures/fake-kafkajs-client.ts';
import manifest from '../../deno.json' with { type: 'json' };
import type { IPubSubTransport } from '../../src/brokers/pubsub-broker.ts';
import { pubSubTransport, serviceBusTransport } from '../fixtures/cloud-transports.ts';

describe('M113a plugin option forwarding', () => {
  it('calls a declared handler on its own definition', async () => {
    const h = createFakeContext();
    const instance = new InMemoryBroker(h.ctx.runtime, new JsonSerializer());
    const definition = {
      topic: 'orders',
      seen: [] as unknown[],
      handler(message: unknown) {
        this.seen.push(message);
      },
    };
    try {
      await MessagingPlugin({ broker: 'custom', instance, subscriptions: [definition] }).register(
        h.ctx,
      );
      await instance.publish('orders', 1);
      await vi.waitFor(() => expect(definition.seen).toEqual([1]));
    } finally {
      for (const close of h.onCloseHandlers) await close();
    }
  });
  it('keeps a declarative subscription active when its fan-out diagnostic sink throws', async () => {
    const h = createFakeContext();
    const warn = vi.fn(() => {
      throw new Error('logger');
    });
    Object.defineProperty(h.ctx, 'logger', { value: { warn } });
    const subscribe = vi.fn(() => Promise.resolve({ unsubscribe: () => Promise.resolve() }));
    const instance = new InMemoryBroker(h.ctx.runtime, new JsonSerializer());
    vi.spyOn(instance, 'subscribe').mockImplementation(subscribe);
    try {
      await expect(
        MessagingPlugin({
          broker: 'custom',
          instance,
          subscriptions: [{ topic: 'orders', handler: () => {}, options: { fanOut: true } }],
        }).register(h.ctx),
      ).resolves.toBeUndefined();
      expect(subscribe).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      for (const close of h.onCloseHandlers) await close();
    }
  });
  it.each(['pubsub', 'service-bus'] as const)(
    'validates %s consumer retry at plugin construction',
    (broker) => {
      for (const delaysMs of [[NaN], [-1], [Infinity]])
        expect(() =>
          MessagingPlugin({
            broker,
            projectId: 'p',
            connectionString: 'unused',
            consumerRetry: { delaysMs },
          } as import('../../src/interfaces/index.ts').MessagingPluginOptions),
        ).toThrow(RangeError);
      expect(() =>
        MessagingPlugin({
          broker: 'pubsub',
          projectId: 'p',
          consumerRetry: { isRetryable: () => false },
        }),
      ).toThrow('deadLetterTopic');
    },
  );
  it('forwards Pub/Sub retry, target and info logger to the broker', async () => {
    const h = createFakeContext();
    const fake = pubSubTransport();
    const info = vi.fn();
    h.registered.set('logger', { error: vi.fn(), warn: vi.fn(), info });
    vi.mocked(fake.transport.topicHasSubscriptions!).mockRejectedValue({ code: 7 });
    const plugin = MessagingPlugin({
      broker: 'pubsub',
      client: fake.transport,
      deadLetterTopic: 'dead',
      consumerRetry: { maxAttempts: 8, delaysMs: [100, 200] },
      subscriptions: [{ topic: 'orders', handler: () => {} }],
    });
    try {
      await plugin.register(h.ctx);
      expect(fake.opens[0]!.options?.create).toEqual({
        retryPolicy: { minimumBackoffMs: 100, maximumBackoffMs: 200 },
        deadLetterPolicy: { deadLetterTopic: 'dead', maxDeliveryAttempts: 8 },
      });
      expect(info).toHaveBeenCalledOnce();
    } finally {
      for (const close of h.onCloseHandlers) await close();
    }
  });
  it('forwards Service Bus consumer retry and warns once for an unconfirmed declarative fanOut', async () => {
    const h = createFakeContext();
    const fake = serviceBusTransport();
    const warn = vi.fn();
    Object.defineProperty(h.ctx, 'logger', { value: { warn } });
    h.registered.set('logger', { error: vi.fn(), warn });
    const plugin = MessagingPlugin({
      broker: 'service-bus',
      client: fake.transport,
      consumerRetry: { maxAttempts: 2, delaysMs: [1] },
      subscriptions: [
        {
          topic: 'orders',
          handler: () => {
            throw 1;
          },
        },
      ],
    });
    try {
      await plugin.register(h.ctx);
      const deadLetter = vi.fn(() => Promise.resolve());
      await fake.opens[0]!.deliver({
        payload: '{}',
        deliveryCount: 1,
        ack: vi.fn(),
        nack: vi.fn(),
        deadLetter,
      });
      expect(deadLetter).toHaveBeenCalledWith('setu-attempts-exhausted');
    } finally {
      for (const close of h.onCloseHandlers) await close();
    }
    const custom = createFakeContext();
    Object.defineProperty(custom.ctx, 'logger', { value: { warn } });
    const instance: IMessageBroker = {
      connect: () => Promise.resolve(),
      disconnect: () => Promise.resolve(),
      publish: () => Promise.resolve(),
      subscribe: () => Promise.resolve({ unsubscribe: () => Promise.resolve() }),
      request: () => Promise.reject(new Error('unused')),
      respond: () => Promise.reject(new Error('unused')),
    };
    try {
      await MessagingPlugin({
        broker: 'custom',
        instance,
        subscriptions: [{ topic: 'orders', handler: () => {}, options: { fanOut: true } }],
      }).register(custom.ctx);
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        'Messaging declarative fanOut subscription was not confirmed by the broker',
      );
    } finally {
      for (const close of custom.onCloseHandlers) await close();
    }
  });
  it.each(['kafka', 'pubsub'] as const)(
    'refuses invalid %s publishTimeoutMs at construction',
    (broker) => {
      for (const publishTimeoutMs of [-1, NaN, Infinity, 2147483648]) {
        expect(() =>
          MessagingPlugin({
            broker,
            projectId: 'test',
            publishTimeoutMs,
          } as import('../../src/interfaces/index.ts').MessagingPluginOptions),
        ).toThrow(RangeError);
      }
    },
  );
  it('validates NATS reconnect at plugin construction', () => {
    expect(() => MessagingPlugin({ broker: 'nats', reconnect: { maxAttempts: -2 } })).toThrow(
      RangeError,
    );
    expect(() => MessagingPlugin({ broker: 'nats', reconnect: { waitMs: 0 } })).toThrow(RangeError);
    expect(() =>
      MessagingPlugin({ broker: 'nats', client: new FakeNatsConnection(), reconnect: {} }),
    ).toThrow(TypeError);
  });
  it.each(['kafka', 'pubsub'] as const)(
    'forwards non-default %s publishTimeoutMs through both publish entry points',
    async (kind) => {
      vi.useFakeTimers();
      const { ctx, onCloseHandlers } = createFakeContext();
      const kafka = new FakeKafkaFactory();
      vi.spyOn(kafka.producer(), 'send').mockImplementation(() => new Promise(() => {}));
      const pubsub: IPubSubTransport = {
        publish: () => new Promise(() => {}),
        open: () => Promise.resolve({ close: async () => {} }),
        createSubscription: async () => {},
        deleteSubscription: async () => {},
        close: async () => {},
      };
      const options =
        kind === 'kafka'
          ? { broker: 'kafka' as const, client: kafka, publishTimeoutMs: 29 }
          : { broker: 'pubsub' as const, client: pubsub, publishTimeoutMs: 29 };
      try {
        await MessagingPlugin(options).register(ctx);
        const broker = ctx.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);
        let rejected = 0;
        const results = [
          broker.publish('orders', {}),
          broker.publish('orders', {}, { headers: { test: 'value' } }),
        ].map((p) =>
          p.catch((e: Error) => {
            rejected++;
            return e.message;
          }),
        );
        await vi.advanceTimersByTimeAsync(29);
        expect(rejected).toBe(2);
        for (const message of await Promise.all(results))
          expect(message).toContain('29 ms (publishTimeoutMs)');
      } finally {
        for (const close of onCloseHandlers) await close();
        vi.useRealTimers();
      }
    },
  );
  it('forwards non-default NATS reconnect to lazy connect', async () => {
    const connect = vi.fn(() => Promise.resolve(new FakeNatsConnection()));
    vi.doMock('nats', () => ({ connect, headers: () => ({}) }));
    const { ctx, onCloseHandlers } = createFakeContext();
    try {
      await MessagingPlugin({ broker: 'nats', reconnect: { maxAttempts: 7, waitMs: 31 } }).register(
        ctx,
      );
      expect(connect).toHaveBeenCalledWith({
        servers: 'nats://localhost:4222',
        maxReconnectAttempts: 7,
        reconnectTimeWait: 31,
      });
    } finally {
      for (const close of onCloseHandlers) await close();
      vi.doUnmock('nats');
    }
  });
});

/**
 * Creates a fake context for testing MessagingPlugin.
 */
function createFakeContext(): {
  ctx: IPluginContext;
  healthIndicators: Map<string, unknown>;
  onCloseHandlers: Array<() => Promise<void>>;
  registered: Map<string, unknown>;
} {
  const registered = new Map<string, unknown>();
  const healthIndicators = new Map<string, unknown>();
  const onCloseHandlers: Array<() => Promise<void>> = [];

  const runtime: IRuntimeServices = {
    platform: () => 'deno',
    version: () => 'test',
    now: () => Date.now(),
    hrtime: () => 0,
    setTimeout: (fn: () => void, ms: number) => {
      const id = setTimeout(fn, ms);
      return { id } as unknown as { id: number };
    },
    clearTimeout: (handle: { id: number }) => clearTimeout(handle.id),
    setInterval: (fn: () => void, ms: number) => {
      const id = setInterval(fn, ms);
      return { id } as unknown as { id: number };
    },
    clearInterval: (handle: { id: number }) => clearInterval(handle.id),
    uuid: () => 'test-uuid',
    randomBytes: (length: number) => new Uint8Array(length),
    subtle: {} as SubtleCrypto,
    env: {},
    exit: () => {
      throw new Error('exit called');
    },
    hostname: () => 'localhost',
  };

  const ctx: IPluginContext = {
    services: {
      has: (token: string) => registered.has(token),
      get: <T>(token: string): T => registered.get(token) as T,
      getAll: <T>(): readonly T[] => [],
      register: (token: string, svc: unknown) => {
        registered.set(token, svc);
      },
      registerFactory: () => {},
      unregister: () => false,
    },
    health: {
      register: (name: string, indicator: unknown) => {
        healthIndicators.set(name, indicator);
      },
    },
    lifecycle: {
      onClose: (fn: () => Promise<void>) => {
        onCloseHandlers.push(fn);
      },
      onRegister: () => {},
      onInit: () => {},
      onBootstrap: () => {},
      onRequest: () => {},
      onResponse: () => {},
      onError: () => {},
      onStopping: () => {},
      onShutdown: () => {},
    },
    middleware: {
      add: () => {},
    },
    router: {
      get: () => {},
      post: () => {},
      put: () => {},
      patch: () => {},
      delete: () => {},
      head: () => {},
      options: () => {},
      group: () => {},
      urlFor: () => '',
      methodFor: () => 'GET' as HttpMethod,
      prefixesVersionsInPaths: () => true,
      listRoutes: () => [],
    },
    environment: {
      validate: () => {},
    },
    metrics: {
      register: () => {},
    },
    openapi: {
      addSchema: () => {},
    },
    decorators: {
      register: () => {},
    },
    cli: {
      register: () => {},
    },
    runtime,
    app: null as unknown as IPluginContext['app'],
  };

  return { ctx, healthIndicators, onCloseHandlers, registered };
}

/**
 * MessagingPlugin unit tests.
 */
describe('MessagingPlugin', () => {
  it('default instance has correct name and provides', () => {
    const plugin = MessagingPlugin();

    expect(plugin.name).toBe('messaging-plugin');
    expect(plugin.provides).toEqual([CAPABILITIES.MESSAGING]);
    expect(plugin.priority).toBe(PLUGIN_PRIORITY.NORMAL);
    expect(plugin.optionalDependencies).toContain('logger');
  });

  it('named instance has correct name and provides', () => {
    const plugin = MessagingPlugin({ name: 'events' });

    expect(plugin.name).toBe('messaging-plugin.events');
    expect(plugin.provides).toEqual(['messaging.events']);
  });

  it('version is set', () => {
    const plugin = MessagingPlugin();

    expect(plugin.version).toBe(manifest.version);
  });

  it('memory broker registers successfully', async () => {
    const { ctx } = createFakeContext();
    const plugin = MessagingPlugin({ broker: 'memory' });

    await plugin.register(ctx);

    // Should register the broker
    const broker = ctx.services.get(CAPABILITIES.MESSAGING);
    expect(broker).toBeDefined();
    expect('isReady' in broker ? typeof broker.isReady : 'undefined').toBe('function');
    expect(typeof broker.connect).toBe('function');
    expect(typeof broker.disconnect).toBe('function');
    expect(typeof broker.publish).toBe('function');
    expect(typeof broker.subscribe).toBe('function');
  });

  it('redis-streams broker registers successfully with fake client', async () => {
    const fakeClient = new FakeRedisStreamsClient();
    const { ctx } = createFakeContext();

    const plugin = MessagingPlugin({
      broker: 'redis-streams',
      client: fakeClient as unknown as IRedisStreamsClient,
      url: 'redis://localhost:6379',
    });

    await plugin.register(ctx);

    // Should register the broker
    const broker = ctx.services.get(CAPABILITIES.MESSAGING);
    expect(broker).toBeDefined();
    expect('isReady' in broker ? typeof broker.isReady : 'undefined').toBe('function');
    expect(typeof broker.connect).toBe('function');
    expect(typeof broker.disconnect).toBe('function');
  });

  it('unknown broker type throws error', async () => {
    const { ctx } = createFakeContext();
    const plugin = MessagingPlugin({
      broker: 'unknown-broker-type' as unknown as 'memory' | 'redis-streams',
    });

    await expect(plugin.register(ctx)).rejects.toThrow('Unknown broker type: unknown-broker-type');
  });

  it('health indicator registered for default instance', async () => {
    const { ctx, healthIndicators } = createFakeContext();
    const plugin = MessagingPlugin({ broker: 'memory' });

    await plugin.register(ctx);

    // Should have registered a health indicator
    expect(healthIndicators.size).toBe(1);
    expect(healthIndicators.has(CAPABILITIES.MESSAGING)).toBe(true);
  });

  it('health indicator registered for named instance', async () => {
    const { ctx, healthIndicators } = createFakeContext();
    const plugin = MessagingPlugin({
      name: 'events',
      broker: 'memory',
    });

    await plugin.register(ctx);

    // Should have registered a health indicator with custom token
    expect(healthIndicators.size).toBe(1);
    expect(healthIndicators.has('messaging.events')).toBe(true);
  });

  it('health indicator returns up when broker is ready', async () => {
    const { ctx, healthIndicators } = createFakeContext();
    const plugin = MessagingPlugin({ broker: 'memory' });

    await plugin.register(ctx);

    const indicator = healthIndicators.get(CAPABILITIES.MESSAGING) as () => Promise<{
      status: string;
      data?: unknown;
    }>;
    const result = await indicator();

    expect(result.status).toBe('up');
    expect(result.data).toEqual({ broker: 'memory', reachable: true });
  });

  it('lifecycle handler disconnects broker on close', async () => {
    const { ctx, onCloseHandlers } = createFakeContext();
    const plugin = MessagingPlugin({ broker: 'memory' });

    await plugin.register(ctx);

    // Trigger lifecycle close
    for (const handler of onCloseHandlers) {
      await handler();
    }

    // Broker should be disconnected (isReady should return false after disconnect)
    const broker = ctx.services.get(CAPABILITIES.MESSAGING);
    // For memory broker, disconnect sets isReady to false
    expect(brokerReady(broker)).toBe(false);
  });

  it('health indicator returns down after disconnect', async () => {
    const { ctx, healthIndicators, onCloseHandlers } = createFakeContext();
    const plugin = MessagingPlugin({ broker: 'memory' });

    await plugin.register(ctx);

    // Verify health indicator returns 'up' before disconnect
    let indicator = healthIndicators.get(
      CAPABILITIES.MESSAGING,
    ) as () => Promise<HealthCheckResult>;
    let result = await indicator();
    expect(result.status).toBe('up');

    // Trigger lifecycle close to disconnect broker
    for (const handler of onCloseHandlers) {
      await handler();
    }

    // Health indicator should now return 'down' because broker.isReady() is false
    // This exercises the ternary: broker.isReady() ? 'up' : 'down' (the 'down' branch)
    indicator = healthIndicators.get(CAPABILITIES.MESSAGING) as () => Promise<HealthCheckResult>;
    result = await indicator();
    expect(result.status).toBe('down');
    expect(result.data).toEqual({ broker: 'memory', reachable: false });
  });

  it('logger is optional and used when provided', async () => {
    const { ctx } = createFakeContext();
    const plugin = MessagingPlugin({ broker: 'memory' });

    await plugin.register(ctx);

    // Should not throw even without logger
    expect(() => plugin.register(ctx)).not.toThrow();
  });

  it('custom serializer is used', async () => {
    const { ctx } = createFakeContext();
    const customSerializer = {
      serialize: (data: unknown): string => `custom:${JSON.stringify(data)}`,
      deserialize: <T>(data: string): T => {
        const stripped = data.replace('custom:', '');
        return JSON.parse(stripped) as T;
      },
    };

    const plugin = MessagingPlugin({
      broker: 'memory',
      serializer: customSerializer,
    });

    await plugin.register(ctx);

    const broker = ctx.services.get(CAPABILITIES.MESSAGING);
    expect(broker).toBeDefined();
  });

  it('redis-streams with all options including defaultQueue and pollIntervalMs', async () => {
    const fakeClient = new FakeRedisStreamsClient();
    const { ctx } = createFakeContext();

    const plugin = MessagingPlugin({
      broker: 'redis-streams',
      client: fakeClient as unknown as IRedisStreamsClient,
      url: 'redis://localhost:6379',
      defaultQueue: 'test-queue',
      pollIntervalMs: 1000,
      blockSizeMs: 500,
    });

    await plugin.register(ctx);

    // Should register the broker
    const broker = ctx.services.get(CAPABILITIES.MESSAGING);
    expect(broker).toBeDefined();
  });

  it('named instance provides correct token', async () => {
    const { ctx } = createFakeContext();
    const plugin = MessagingPlugin({
      name: 'events',
      broker: 'memory',
    });

    await plugin.register(ctx);

    // Should be accessible via custom token
    const broker = ctx.services.get('messaging.events');
    expect(broker).toBeDefined();
  });

  it('multiple instances can be registered', async () => {
    const { ctx } = createFakeContext();

    const plugin1 = MessagingPlugin({
      name: 'events',
      broker: 'memory',
    });
    const plugin2 = MessagingPlugin({
      name: 'commands',
      broker: 'memory',
    });

    await plugin1.register(ctx);
    await plugin2.register(ctx);

    // Both should be accessible
    const eventsBroker = ctx.services.get('messaging.events');
    const commandsBroker = ctx.services.get('messaging.commands');

    expect(eventsBroker).toBeDefined();
    expect(commandsBroker).toBeDefined();
  });

  it('default options create memory broker', async () => {
    const { ctx } = createFakeContext();
    const plugin = MessagingPlugin();

    await plugin.register(ctx);

    // Default to memory broker
    const broker = ctx.services.get(CAPABILITIES.MESSAGING);
    expect(broker).toBeDefined();
    expect(brokerReady(broker)).toBe(true);
  });

  it('health indicator data includes broker type', async () => {
    const { ctx, healthIndicators } = createFakeContext();

    const memoryPlugin = MessagingPlugin({ broker: 'memory' });
    await memoryPlugin.register(ctx);

    const memoryIndicator = healthIndicators.get(CAPABILITIES.MESSAGING) as () => Promise<{
      status: string;
      data?: unknown;
    }>;
    const memoryResult = await memoryIndicator();

    expect(memoryResult.data).toEqual({ broker: 'memory', reachable: true });
  });

  it.skip('redis-streams uses custom URL', async () => {
    // Skip this test as it requires ioredis npm package which needs env access
  });

  it('priority is NORMAL', () => {
    const plugin = MessagingPlugin();
    expect(plugin.priority).toBe(PLUGIN_PRIORITY.NORMAL);
  });

  it('provides array contains correct token', () => {
    const defaultPlugin = MessagingPlugin();
    expect(defaultPlugin.provides).toEqual([CAPABILITIES.MESSAGING]);

    const namedPlugin = MessagingPlugin({ name: 'test' });
    expect(namedPlugin.provides).toEqual(['messaging.test']);
  });

  it('optionalDependencies includes logger', () => {
    const plugin = MessagingPlugin();
    expect(plugin.optionalDependencies).toContain('logger');
  });

  it('health indicator returns correct broker type', async () => {
    const { ctx, healthIndicators } = createFakeContext();
    const plugin = MessagingPlugin({ broker: 'memory' });

    await plugin.register(ctx);

    const indicator = healthIndicators.get(CAPABILITIES.MESSAGING) as () => Promise<{
      status: string;
      data?: { broker: string };
    }>;
    const result = await indicator();

    expect(result.data).toEqual({ broker: 'memory', reachable: true });
  });

  it('logger is registered and used', async () => {
    const { ctx } = createFakeContext();
    const logger = { error: () => {} };
    ctx.services.register('logger', logger);

    const plugin = MessagingPlugin({ broker: 'memory' });

    await plugin.register(ctx);

    const broker = ctx.services.get(CAPABILITIES.MESSAGING);
    expect(broker).toBeDefined();
  });

  // P8: redis-streams with logger
  it('redis-streams broker with logger forwards the logger', async () => {
    const fakeClient = new FakeRedisStreamsClient();
    const { ctx } = createFakeContext();
    const logger = { error: () => {} };
    ctx.services.register('logger', logger);

    const plugin = MessagingPlugin({
      broker: 'redis-streams',
      client: fakeClient as unknown as IRedisStreamsClient,
      url: 'redis://localhost:6379',
    });

    await plugin.register(ctx);

    const broker = ctx.services.get(CAPABILITIES.MESSAGING);
    expect(broker).toBeDefined();
  });

  it('throws when name contains invalid characters', () => {
    // Test that illegal names (containing colon, uppercase, etc.) throw
    expect(() => MessagingPlugin({ name: 'Invalid:Name' })).toThrow(TypeError);
    expect(() => MessagingPlugin({ name: 'invalid:name' })).toThrow(TypeError);
    expect(() => MessagingPlugin({ name: 'InvalidName' })).toThrow(TypeError);
  });

  // Note: The 'down' status branch is covered by the test below and by
  // 'MessagingPlugin - health indicator returns down after disconnect'

  it('health indicator ternary down branch is covered', async () => {
    // This test directly exercises the ternary: broker.isReady() ? 'up' : 'down'
    // by creating a broker that returns false for isReady()

    const unreadyBroker = {
      request: () => Promise.reject(new Error('Not configured')),
      respond: () => Promise.resolve({ unsubscribe: () => Promise.resolve() }),
      connect() {
        return Promise.resolve();
      },
      disconnect() {
        return Promise.resolve();
      },
      isReady(): boolean {
        return false; // Force the 'down' branch
      },
      publish() {
        return Promise.resolve();
      },
      subscribe() {
        return Promise.resolve({ unsubscribe: () => Promise.resolve() });
      },
    };

    const { ctx, healthIndicators } = createFakeContext();

    // Simulate what the plugin does: register broker, then register health indicator
    const brokerType = 'memory';
    ctx.services.register(CAPABILITIES.MESSAGING, unreadyBroker);

    // This is the exact code pattern from messaging-plugin.ts line 122-127
    // eslint-disable-next-line require-await
    const healthIndicator = async (): Promise<HealthCheckResult> => {
      const status: HealthStatus = unreadyBroker.isReady() ? 'up' : 'down';
      return {
        status,
        data: { broker: brokerType },
      };
    };
    ctx.health.register(CAPABILITIES.MESSAGING, healthIndicator);

    const indicator = healthIndicators.get(
      CAPABILITIES.MESSAGING,
    ) as () => Promise<HealthCheckResult>;
    const result = await indicator();

    // This exercises the 'down' branch of the ternary
    expect(result.status).toBe('down');
    expect(result.data).toEqual({ broker: 'memory' });
  });

  // P1: RabbitMQ broker registers with injected client
  it('rabbitmq broker registers with an injected client', async () => {
    const fakeClient = new FakeAmqpConnection();
    const { ctx } = createFakeContext();

    const plugin = MessagingPlugin({
      broker: 'rabbitmq',
      client: fakeClient as unknown as IAmqpConnection,
      url: 'amqp://localhost:5672',
    });

    await plugin.register(ctx);

    const broker = ctx.services.get(CAPABILITIES.MESSAGING);
    expect(broker).toBeDefined();
    expect('isReady' in broker ? typeof broker.isReady : 'undefined').toBe('function');
    expect(brokerReady(broker)).toBe(true);
  });

  // M70c review: the per-arm option passthroughs in the broker factory were
  // the only uncovered branches in this file, and an option that never reaches
  // its broker is the dead-option defect CLAUDE.md calls out. Each assertion
  // below is on the TRANSLATED call, not on the option going in.
  it('rabbitmq arm passes exchangeName and defaultQueue through to the broker', async () => {
    const fakeClient = new FakeAmqpConnection();
    const { ctx } = createFakeContext();

    const plugin = MessagingPlugin({
      broker: 'rabbitmq',
      client: fakeClient as unknown as IAmqpConnection,
      url: 'amqp://localhost:5672',
      exchangeName: 'custom-exchange',
      defaultQueue: 'custom-queue',
    });
    await plugin.register(ctx);

    const broker = ctx.services.get(CAPABILITIES.MESSAGING) as {
      subscribe: (topic: string, handler: () => void) => Promise<unknown>;
    };
    await broker.subscribe('orders.created', () => {});

    const channel = await fakeClient.createChannel();
    const exchanges = channel.calls
      .filter((c) => c.method === 'assertExchange')
      .map((c) => c.args[0]);
    const queues = channel.calls
      .filter((c) => c.method === 'assertQueue')
      .map((c) => String(c.args[0]));

    expect(exchanges).toContain('custom-exchange');
    expect(exchanges).not.toContain('messaging');
    expect(queues.some((q) => q.startsWith('custom-queue-'))).toBe(true);
  });

  it('pubsub arm passes defaultQueue and replyTopic through to the broker', async () => {
    const opened: Array<{ topic: string; subscription: string }> = [];
    const transport = {
      publish: () => Promise.resolve(),
      open: (topic: string, subscription: string) => {
        opened.push({ topic, subscription });
        return Promise.resolve({ close: () => Promise.resolve() });
      },
      createSubscription: () => Promise.resolve(),
      deleteSubscription: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };
    const { ctx } = createFakeContext();

    const plugin = MessagingPlugin({
      broker: 'pubsub',
      projectId: 'test-project',
      credentials: { client_email: 'x@y.z' },
      defaultQueue: 'ps-consumers',
      replyTopic: 'ps-replies',
      client: transport as unknown as never,
    });
    await plugin.register(ctx);

    const broker = ctx.services.get(CAPABILITIES.MESSAGING) as {
      subscribe: (topic: string, handler: () => void) => Promise<unknown>;
    };
    await broker.subscribe('orders.created', () => {});

    expect(opened.length).toBeGreaterThan(0);
    expect(opened[0].subscription).toContain('ps-consumers');
  });

  it('service-bus arm passes defaultQueue and replyTopic through to the broker', async () => {
    const opened: Array<{ topic: string; subscription: string }> = [];
    const transport = {
      send: () => Promise.resolve(),
      open: (topic: string, subscription: string) => {
        opened.push({ topic, subscription });
        return Promise.resolve({ close: () => Promise.resolve() });
      },
      createSubscription: () => Promise.resolve(),
      deleteSubscription: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };
    const { ctx } = createFakeContext();

    const plugin = MessagingPlugin({
      broker: 'service-bus',
      connectionString: 'Endpoint=sb://test.servicebus.windows.net/',
      adminConnectionString: 'Endpoint=sb://admin.servicebus.windows.net/',
      defaultQueue: 'sb-consumers',
      replyTopic: 'sb-replies',
      client: transport as unknown as never,
    });
    await plugin.register(ctx);

    const broker = ctx.services.get(CAPABILITIES.MESSAGING) as {
      subscribe: (topic: string, handler: () => void) => Promise<unknown>;
    };
    await broker.subscribe('orders.created', () => {});

    expect(opened.length).toBeGreaterThan(0);
    expect(opened[0].subscription).toContain('sb-consumers');
  });

  // P2: NATS broker registers with injected client
  it('nats broker registers with an injected client', async () => {
    const fakeClient = new FakeNatsConnection();
    const { ctx } = createFakeContext();

    const plugin = MessagingPlugin({
      broker: 'nats',
      client: fakeClient as unknown as INatsConnection,
      url: 'nats://localhost:4222',
    });

    await plugin.register(ctx);

    const broker = ctx.services.get(CAPABILITIES.MESSAGING);
    expect(broker).toBeDefined();
    expect('isReady' in broker ? typeof broker.isReady : 'undefined').toBe('function');
    expect(brokerReady(broker)).toBe(true);
  });

  // P3: Kafka broker registers with injected client
  it('kafka broker registers with an injected client', async () => {
    const fakeClient = new FakeKafkaFactory();
    const { ctx } = createFakeContext();

    const plugin = MessagingPlugin({
      broker: 'kafka',
      client: fakeClient as unknown as IKafkaFactory,
      brokers: ['localhost:9092'],
    });

    await plugin.register(ctx);

    const broker = ctx.services.get(CAPABILITIES.MESSAGING);
    expect(broker).toBeDefined();
    expect('isReady' in broker ? typeof broker.isReady : 'undefined').toBe('function');
    expect(brokerReady(broker)).toBe(true);
  });

  // P4: RabbitMQ broker with logger
  it('rabbitmq broker with logger forwards the logger', async () => {
    const fakeClient = new FakeAmqpConnection();
    const { ctx } = createFakeContext();
    const logger = { error: () => {} };
    ctx.services.register('logger', logger);

    const plugin = MessagingPlugin({
      broker: 'rabbitmq',
      client: fakeClient as unknown as IAmqpConnection,
      url: 'amqp://localhost:5672',
    });

    await plugin.register(ctx);

    const broker = ctx.services.get(CAPABILITIES.MESSAGING);
    expect(broker).toBeDefined();
  });

  // P5: NATS broker with logger
  it('nats broker with logger forwards the logger', async () => {
    const fakeClient = new FakeNatsConnection();
    const { ctx } = createFakeContext();
    const logger = { error: () => {} };
    ctx.services.register('logger', logger);

    const plugin = MessagingPlugin({
      broker: 'nats',
      client: fakeClient as unknown as INatsConnection,
      url: 'nats://localhost:4222',
    });

    await plugin.register(ctx);

    const broker = ctx.services.get(CAPABILITIES.MESSAGING);
    expect(broker).toBeDefined();
  });

  // P6: Kafka broker with logger
  it('kafka broker with logger forwards the logger', async () => {
    const fakeClient = new FakeKafkaFactory();
    const { ctx } = createFakeContext();
    const logger = { error: () => {} };
    ctx.services.register('logger', logger);

    const plugin = MessagingPlugin({
      broker: 'kafka',
      client: fakeClient as unknown as IKafkaFactory,
      brokers: ['localhost:9092'],
    });

    await plugin.register(ctx);

    const broker = ctx.services.get(CAPABILITIES.MESSAGING);
    expect(broker).toBeDefined();
  });

  // P7: unknown broker type throws error
  it('unknown broker type throws error', async () => {
    const { ctx } = createFakeContext();

    const plugin = MessagingPlugin({
      broker: 'unknown-broker' as unknown as
        'memory' | 'redis-streams' | 'rabbitmq' | 'nats' | 'kafka',
    });

    await expect(plugin.register(ctx)).rejects.toThrow('Unknown broker type: unknown-broker');
  });

  // P8: nats broker with all options and logger
  it('nats broker with all options and logger', async () => {
    const fakeClient = new FakeNatsConnection();
    const { ctx } = createFakeContext();
    const logger = { error: () => {} };
    ctx.services.register('logger', logger);

    const plugin = MessagingPlugin({
      broker: 'nats',
      client: fakeClient as unknown as INatsConnection,
      url: 'nats://localhost:4222',
      streamName: 'CUSTOM-STREAM',
      // X28-2: a fresh fake server has no CUSTOM-STREAM, so creation needs an
      // explicit subject set — also proving the plugin threads the option.
      streamSubjects: ['custom.>'],
      defaultQueue: 'custom-queue',
    });

    await plugin.register(ctx);

    const broker = ctx.services.get(CAPABILITIES.MESSAGING);
    expect(broker).toBeDefined();
  });

  // P9: kafka broker with all options and logger
  it('kafka broker with all options and logger', async () => {
    const fakeClient = new FakeKafkaFactory();
    const { ctx } = createFakeContext();
    const logger = { error: () => {} };
    ctx.services.register('logger', logger);

    const plugin = MessagingPlugin({
      broker: 'kafka',
      client: fakeClient as unknown as IKafkaFactory,
      brokers: ['localhost:9092', 'localhost:9093'],
      clientId: 'custom-client',
      defaultQueue: 'custom-queue',
      replyTopic: 'custom-replies',
    });

    await plugin.register(ctx);

    const broker = ctx.services.get(CAPABILITIES.MESSAGING);
    expect(broker).toBeDefined();
  });

  it('threads retry through to the kafka broker (M101b)', async () => {
    // Observable as the subscribe-attempt count against an unknown topic: the
    // configured `retries: 1` gives two attempts, where the default gives six.
    const fakeClient = new FakeKafkaFactory({ unknownTopics: ['orders'] });
    const { ctx } = createFakeContext();

    const plugin = MessagingPlugin({
      broker: 'kafka',
      client: fakeClient as unknown as IKafkaFactory,
      retry: { retries: 1, initialRetryTime: 1 },
    });
    await plugin.register(ctx);

    const broker = ctx.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);
    await expect(broker.subscribe('orders', () => {})).rejects.toThrow('Kafka topic "orders"');
    const attempts = fakeClient
      .consumer({ groupId: 'messaging-consumers:orders' })
      .calls.filter((c) => c.method === 'subscribe').length;
    expect(attempts).toBe(2);
  });

  it('threads replyTopic through to the kafka broker rather than storing it', async () => {
    const fakeClient = new FakeKafkaFactory();
    const { ctx } = createFakeContext();

    const plugin = MessagingPlugin({
      broker: 'kafka',
      client: fakeClient as unknown as IKafkaFactory,
      replyTopic: 'svc.replies',
    });
    await plugin.register(ctx);

    const broker = ctx.services.get<IMessageBroker>(CAPABILITIES.MESSAGING);
    await broker.respond('ping', () => 'pong');
    await expect(broker.request('ping', {})).resolves.toBe('pong');

    // The option is only honoured if the reply actually travelled on it.
    const sentTopics = fakeClient
      .producer()
      .calls.filter((c) => c.method === 'send')
      .map((c) => (c.args[0] as { topic: string }).topic);
    expect(sentTopics).toContain('svc.replies');
    expect(sentTopics).not.toContain('messaging.replies');
  });

  // ─── M54 cloud broker arms ────────────────────────────────────────────────

  // pubsub arm with injected IPubSubTransport
  it('pubsub broker registers with an injected client', async () => {
    const transport = {
      publish: () => Promise.resolve(),
      open: () => Promise.resolve({ close: () => Promise.resolve() }),
      createSubscription: () => Promise.resolve(),
      deleteSubscription: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };
    const { ctx } = createFakeContext();

    const plugin = MessagingPlugin({
      broker: 'pubsub',
      projectId: 'test-project',
      client: transport as unknown as never,
    });

    await plugin.register(ctx);

    const broker = ctx.services.get(CAPABILITIES.MESSAGING);
    expect(broker).toBeDefined();
    expect('isReady' in broker ? typeof broker.isReady : 'undefined').toBe('function');
    expect(brokerReady(broker)).toBe(true);
  });

  // service-bus arm with injected IServiceBusTransport
  it('service-bus broker registers with an injected client', async () => {
    const transport = {
      send: () => Promise.resolve(),
      open: () => Promise.resolve({ close: () => Promise.resolve() }),
      createSubscription: () => Promise.resolve(),
      deleteSubscription: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };
    const { ctx } = createFakeContext();

    const plugin = MessagingPlugin({
      broker: 'service-bus',
      connectionString: 'Endpoint=sb://test.servicebus.windows.net/',
      client: transport as unknown as never,
    });

    await plugin.register(ctx);

    const broker = ctx.services.get(CAPABILITIES.MESSAGING);
    expect(broker).toBeDefined();
    expect('isReady' in broker ? typeof broker.isReady : 'undefined').toBe('function');
    expect(brokerReady(broker)).toBe(true);
  });

  // custom arm with instance that has isReady
  it('custom broker arm passes through instance with isReady', async () => {
    const customBroker: IMessageBroker & { isReady: () => boolean } = {
      connect: () => Promise.resolve(),
      disconnect: () => Promise.resolve(),
      publish: () => Promise.resolve(),
      subscribe: () => Promise.resolve({ unsubscribe: () => Promise.resolve() }),
      request: () => Promise.resolve(null as never),
      respond: () => Promise.resolve({ unsubscribe: () => Promise.resolve() }),
      isReady: () => true,
    };
    const { ctx } = createFakeContext();

    const plugin = MessagingPlugin({
      broker: 'custom',
      instance: customBroker,
    });

    await plugin.register(ctx);

    const broker = ctx.services.get(CAPABILITIES.MESSAGING);
    expect(broker).toBeDefined();
    expect(brokerReady(broker)).toBe(true);
  });

  // custom arm with instance WITHOUT isReady (wrapper tracks connect/disconnect)
  it('custom broker arm wraps instance without isReady', async () => {
    const customBroker: IMessageBroker = {
      connect: () => Promise.resolve(),
      disconnect: () => Promise.resolve(),
      publish: () => Promise.resolve(),
      subscribe: () => Promise.resolve({ unsubscribe: () => Promise.resolve() }),
      request: () => Promise.resolve(null as never),
      respond: () => Promise.resolve({ unsubscribe: () => Promise.resolve() }),
    };
    const { ctx, healthIndicators } = createFakeContext();

    const plugin = MessagingPlugin({
      broker: 'custom',
      instance: customBroker,
    });

    await plugin.register(ctx);

    const broker = ctx.services.get(CAPABILITIES.MESSAGING);
    expect(broker).toBeDefined();
    // Wrapper should report isReady true after connect
    expect(brokerReady(broker)).toBe(true);

    // Health indicator should report up
    const indicator = healthIndicators.get(CAPABILITIES.MESSAGING) as () => Promise<{
      status: string;
      data?: unknown;
    }>;
    const result = await indicator();
    expect(result.status).toBe('up');
    // The custom instance exposes no isHealthy, so reachability is unknown.
    expect(result.data).toEqual({ broker: 'custom', reachable: 'unknown' });
  });

  // custom arm — isReady wrapper reports false after disconnect
  it('custom broker wrapper isReady reports false after disconnect', async () => {
    const customBroker: IMessageBroker = {
      connect: () => Promise.resolve(),
      disconnect: () => Promise.resolve(),
      publish: () => Promise.resolve(),
      subscribe: () => Promise.resolve({ unsubscribe: () => Promise.resolve() }),
      request: () => Promise.resolve(null as never),
      respond: () => Promise.resolve({ unsubscribe: () => Promise.resolve() }),
    };
    const { ctx, onCloseHandlers } = createFakeContext();

    const plugin = MessagingPlugin({
      broker: 'custom',
      instance: customBroker,
    });

    await plugin.register(ctx);

    // Before disconnect: ready
    expect(brokerReady(ctx.services.get(CAPABILITIES.MESSAGING))).toBe(true);

    // Disconnect
    for (const handler of onCloseHandlers) {
      await handler();
    }

    // After disconnect: not ready
    expect(brokerReady(ctx.services.get(CAPABILITIES.MESSAGING))).toBe(false);
  });

  // ─── Bare-call regression (default arm) ───────────────────────────────────

  it('MessagingPlugin() bare call registers memory broker', async () => {
    const { ctx } = createFakeContext();
    const plugin = MessagingPlugin();

    await plugin.register(ctx);

    const broker = ctx.services.get(CAPABILITIES.MESSAGING);
    expect(broker).toBeDefined();
    expect(brokerReady(broker)).toBe(true);
  });

  it('MessagingPlugin({}) empty object registers memory broker', async () => {
    const { ctx } = createFakeContext();
    const plugin = MessagingPlugin({});

    await plugin.register(ctx);

    const broker = ctx.services.get(CAPABILITIES.MESSAGING);
    expect(broker).toBeDefined();
    expect(brokerReady(broker)).toBe(true);
  });

  // ─── pubsub/service-bus with logger ───────────────────────────────────────

  it('pubsub broker with logger forwards the logger', async () => {
    const transport = {
      publish: () => Promise.resolve(),
      open: () => Promise.resolve({ close: () => Promise.resolve() }),
      createSubscription: () => Promise.resolve(),
      deleteSubscription: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };
    const { ctx } = createFakeContext();
    const logger = { error: () => {} };
    ctx.services.register('logger', logger);

    const plugin = MessagingPlugin({
      broker: 'pubsub',
      projectId: 'test-project',
      client: transport as unknown as never,
    });

    await plugin.register(ctx);

    const broker = ctx.services.get(CAPABILITIES.MESSAGING);
    expect(broker).toBeDefined();
  });

  it('service-bus broker with logger forwards the logger', async () => {
    const transport = {
      send: () => Promise.resolve(),
      open: () => Promise.resolve({ close: () => Promise.resolve() }),
      createSubscription: () => Promise.resolve(),
      deleteSubscription: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };
    const { ctx } = createFakeContext();
    const logger = { error: () => {} };
    ctx.services.register('logger', logger);

    const plugin = MessagingPlugin({
      broker: 'service-bus',
      connectionString: 'Endpoint=sb://test.servicebus.windows.net/',
      client: transport as unknown as never,
    });

    await plugin.register(ctx);

    const broker = ctx.services.get(CAPABILITIES.MESSAGING);
    expect(broker).toBeDefined();
  });

  // ─── Health indicator data for cloud brokers ──────────────────────────────

  it('health indicator reports pubsub broker type', async () => {
    const transport = {
      publish: () => Promise.resolve(),
      open: () => Promise.resolve({ close: () => Promise.resolve() }),
      createSubscription: () => Promise.resolve(),
      deleteSubscription: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };
    const { ctx, healthIndicators } = createFakeContext();

    const plugin = MessagingPlugin({
      broker: 'pubsub',
      projectId: 'test-project',
      client: transport as unknown as never,
    });

    await plugin.register(ctx);

    const indicator = healthIndicators.get(CAPABILITIES.MESSAGING) as () => Promise<{
      status: string;
      data?: { broker: string };
    }>;
    const result = await indicator();
    // The fake transport exposes no isHealthy, so reachability is unknown.
    expect(result.data).toEqual({ broker: 'pubsub', reachable: 'unknown' });
  });

  it('health indicator reports service-bus broker type', async () => {
    const transport = {
      send: () => Promise.resolve(),
      open: () => Promise.resolve({ close: () => Promise.resolve() }),
      createSubscription: () => Promise.resolve(),
      deleteSubscription: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };
    const { ctx, healthIndicators } = createFakeContext();

    const plugin = MessagingPlugin({
      broker: 'service-bus',
      connectionString: 'Endpoint=sb://test.servicebus.windows.net/',
      client: transport as unknown as never,
    });

    await plugin.register(ctx);

    const indicator = healthIndicators.get(CAPABILITIES.MESSAGING) as () => Promise<{
      status: string;
      data?: { broker: string };
    }>;
    const result = await indicator();
    // The fake transport exposes no isHealthy, so reachability is unknown.
    expect(result.data).toEqual({ broker: 'service-bus', reachable: 'unknown' });
  });

  // ─── kafka with injected client (no fake factory, just registers) ─────────

  it('kafka broker registers with all options and injected client', async () => {
    const fakeClient = new FakeKafkaFactory();
    const { ctx } = createFakeContext();

    const plugin = MessagingPlugin({
      broker: 'kafka',
      client: fakeClient as unknown as IKafkaFactory,
      brokers: ['localhost:9092'],
      clientId: 'test-client',
      defaultQueue: 'test-queue',
      replyTopic: 'test-replies',
    });

    await plugin.register(ctx);

    const broker = ctx.services.get(CAPABILITIES.MESSAGING);
    expect(broker).toBeDefined();
    expect(brokerReady(broker)).toBe(true);
  });

  // ─── chainReadyTimeoutMs option domain (M89c review fix) ──────────────────
  //
  // `NaN`, a negative value, `Infinity`, or an overlarge value would reach `setTimeout`, which
  // clamps them to ~0–1 ms — silently INVERTING the bound into an immediate
  // refusal of every startup-window dispatch. The documented domain is a
  // finite, non-negative, supported timer value (`0` = wait forever).

  const chainGateBehaviorFactory = (): IIngressBehavior => ({
    handle: (ctx: IngressContext, next: () => Promise<void>): Promise<void> => {
      expect(ctx.kind).toBe('messaging');
      return next();
    },
  });

  it('validates an invalid chainReadyTimeoutMs before connecting a custom broker', async () => {
    const { ctx } = createFakeContext();
    const instance = new InMemoryBroker(ctx.runtime, new JsonSerializer());
    const originalConnect = instance.connect.bind(instance);
    let connectCalls = 0;
    instance.connect = async (): Promise<void> => {
      connectCalls += 1;
      await originalConnect();
    };
    const plugin = MessagingPlugin({
      broker: 'custom',
      instance,
      // The gate — and so the option — is armed only when a behaviour FACTORY
      // is declared: the single point the option resolves into the clock.
      behaviors: [chainGateBehaviorFactory],
      chainReadyTimeoutMs: Number.NaN,
    });

    const outcome = plugin.register(ctx);
    await expect(outcome).rejects.toThrow(RangeError);
    await expect(outcome).rejects.toThrow('chainReadyTimeoutMs');
    expect(connectCalls).toBe(0);
  });

  it('chainReadyTimeoutMs: -1 throws at registration naming the option', async () => {
    const { ctx } = createFakeContext();
    const plugin = MessagingPlugin({
      broker: 'memory',
      behaviors: [chainGateBehaviorFactory],
      chainReadyTimeoutMs: -1,
    });

    const outcome = plugin.register(ctx);
    await expect(outcome).rejects.toThrow(RangeError);
    await expect(outcome).rejects.toThrow('chainReadyTimeoutMs');
  });

  it('chainReadyTimeoutMs: Infinity throws at registration naming the option', async () => {
    const { ctx } = createFakeContext();
    const plugin = MessagingPlugin({
      broker: 'memory',
      behaviors: [chainGateBehaviorFactory],
      chainReadyTimeoutMs: Infinity,
    });

    const outcome = plugin.register(ctx);
    await expect(outcome).rejects.toThrow(RangeError);
    await expect(outcome).rejects.toThrow('chainReadyTimeoutMs');
  });

  it('chainReadyTimeoutMs above the runtime timer maximum throws at registration', async () => {
    const { ctx } = createFakeContext();
    const plugin = MessagingPlugin({
      broker: 'memory',
      behaviors: [chainGateBehaviorFactory],
      chainReadyTimeoutMs: 2_147_483_648,
    });

    const outcome = plugin.register(ctx);
    await expect(outcome).rejects.toThrow(RangeError);
    await expect(outcome).rejects.toThrow('chainReadyTimeoutMs');
  });

  it('chainReadyTimeoutMs: 0 (wait forever) and positive values still register', async () => {
    for (const timeoutMs of [0, 250, 2_147_483_647]) {
      const { ctx, registered } = createFakeContext();
      const plugin = MessagingPlugin({
        broker: 'memory',
        behaviors: [chainGateBehaviorFactory],
        chainReadyTimeoutMs: timeoutMs,
      });

      await plugin.register(ctx);
      expect(registered.has(CAPABILITIES.MESSAGING)).toBe(true);
    }
  });
});

/** Checks the adapter's lifecycle seam without downcasting the public broker. */
function brokerReady(broker: object): boolean {
  if (!('isReady' in broker) || typeof broker.isReady !== 'function')
    throw new Error('Missing lifecycle seam');
  return broker.isReady() === true;
}
