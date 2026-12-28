import { describe, expect, it, vi } from 'vitest';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { CAPABILITIES } from '@setu-ts/common';
import type { HealthIndicatorFn, IDomainEvent, IPlugin, IPluginContext } from '@setu-ts/common';
import { refusedValues } from '../../../common/test/fixtures/odd-values.ts';
import {
  defineIntegrationEvent,
  EventsMessagingBridge,
  GcpPubSubBroker,
  InMemoryBroker,
  JsonSerializer,
  KafkaBroker,
  MessagingPlugin,
  NatsBroker,
  onIntegrationEvent,
  publishIntegrationEvent,
  RabbitMqBroker,
  RedisStreamsBroker,
  ServiceBusBroker,
} from '../../src/index.ts';
import type {
  EventsMessagingBridgeOptions,
  ICustomMessageBroker,
  InMemoryBrokerOptions,
  KafkaOptions,
  MessagingCommonOptions,
  MessagingPluginOptions,
  NatsOptions,
  PubSubOptions,
  RabbitMqOptions,
  RedisStreamsOptions,
  ServiceBusOptions,
  ServiceBusRetryOptions,
  SubscriptionDefinition,
} from '../../src/index.ts';
import { asBrokerAdapter } from '../../src/brokers/custom-adapter.ts';
import type { MessageBrokerAdapter } from '../../src/brokers/message-broker.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';
import { pubSubTransport, serviceBusTransport } from '../fixtures/cloud-transports.ts';
import { FakeAmqpConnection } from '../fixtures/fake-amqplib-client.ts';
import { FakeRedisStreamsClient } from '../fixtures/fake-ioredis-client.ts';
import { FakeJetStream } from '../fixtures/fake-jetstream.ts';
import { FakeKafkaCluster } from '../fixtures/fake-kafka-cluster.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';

type Case =
  | { kind: Parameters<typeof refusedValues>[0]; accept: readonly string[]; control: unknown }
  | { skip: string };

/** Builds one table's option with every odd value, and once with a good one. */
function cases<T>(
  name: string,
  table: Record<keyof Required<T>, Case>,
  build: (key: string, value: unknown) => unknown,
): void {
  describe(name, () => {
    for (const [key, row] of Object.entries<Case>(table)) {
      if ('skip' in row) continue;
      it(`${key} accepts its declared values`, () => {
        for (const input of refusedValues(row.kind, row.accept)) {
          expect(() => build(key, input.make()), input.label).toThrow(key);
        }
        expect(() => build(key, row.control)).not.toThrow();
      });
    }
  });
}

const optional = ['undefined'];
const text = (control: string): Case => ({ kind: 'text', accept: optional, control });
/** Any string passes here: an empty one is refused by `connect()`, a missing one too. */
const credential: Case = {
  kind: 'text',
  accept: [
    'undefined',
    'empty text',
    'blank text',
    'text with trailing format character',
    'path with control character',
  ],
  control: 'Endpoint=sb://local/',
};
/** A whole number of at least 1. The highest value has a test of its own. */
const bound: Case = { kind: 'number', accept: optional, control: 5 };
const retry: Case = {
  kind: 'object',
  accept: ['undefined', 'false'],
  control: { maxAttempts: 2 },
};
const CLIENT = 'Checked when the broker connects.';
const LOGGER = 'Guarded where the broker takes it.';

const runtime = createFakeRuntime();
const serializer = new JsonSerializer();

cases<InMemoryBrokerOptions>(
  'InMemoryBroker options',
  {
    warn: { kind: 'func', accept: optional, control: () => {} },
    onDispatchError: { kind: 'func', accept: optional, control: () => {} },
  },
  (key, value) => new InMemoryBroker(runtime, serializer, { [key]: value }),
);

const redis: Record<keyof Required<RedisStreamsOptions>, Case> = {
  url: text('redis://localhost'),
  defaultQueue: text('orders'),
  pollIntervalMs: { kind: 'timerMs', accept: optional, control: 5 },
  blockSizeMs: { kind: 'timerMs', accept: ['undefined', 'zero'], control: 0 },
  trimHandled: { kind: 'boolean', accept: optional, control: false },
  maxStreamLength: { kind: 'timerMs', accept: optional, control: 10 },
  publishTimeoutMs: bound,
  consumerRetry: retry,
  reclaimIntervalMs: { kind: 'timerMs', accept: optional, control: 5 },
  deadLetterMaxLen: { kind: 'timerMs', accept: optional, control: 5 },
  consumerIdleSweepMs: { kind: 'timerMs', accept: optional, control: 5 },
  client: { skip: CLIENT },
  logger: { skip: LOGGER },
  connectionErrorReporter: { kind: 'object', accept: optional, control: { report: () => {} } },
};
const rabbit: Record<keyof Required<RabbitMqOptions>, Case> = {
  url: text('amqp://localhost'),
  exchangeName: text('events'),
  defaultQueue: text('orders'),
  persistentMessages: { kind: 'boolean', accept: optional, control: false },
  publishTimeoutMs: bound,
  consumerRetry: retry,
  deadLetterMaxLength: bound,
  prefetch: bound,
  client: { skip: CLIENT },
  logger: { skip: LOGGER },
};
const nats: Record<keyof Required<NatsOptions>, Case> = {
  url: text('nats://localhost'),
  defaultQueue: text('orders'),
  streamName: text('EVENTS'),
  streamSubjects: {
    kind: 'textList',
    accept: ['undefined', 'empty list'],
    control: ['orders.>'],
  },
  headersFactory: { kind: 'func', accept: optional, control: () => ({}) },
  reconnect: { kind: 'object', accept: optional, control: { waitMs: 5 } },
  publishTimeoutMs: bound,
  consumerRetry: retry,
  concurrency: bound,
  client: { skip: CLIENT },
  logger: { skip: LOGGER },
};
const kafka: Record<keyof Required<KafkaOptions>, Case> = {
  brokers: { kind: 'textList', accept: ['undefined', 'empty list'], control: ['localhost:9092'] },
  clientId: text('orders-service'),
  defaultQueue: text('orders'),
  replyTopic: text('replies'),
  retry: { kind: 'object', accept: optional, control: { retries: 1 } },
  publishTimeoutMs: bound,
  consumerRetry: retry,
  client: { skip: CLIENT },
  logger: { skip: LOGGER },
};
const pubsub: Record<keyof Required<PubSubOptions>, Case> = {
  projectId: credential,
  deadLetterTopic: text('dead'),
  defaultQueue: text('orders'),
  replyTopic: text('replies'),
  enableMessageOrdering: { kind: 'boolean', accept: optional, control: true },
  credentials: { skip: 'Handed to the SDK as it is.' },
  consumerRetry: retry,
  concurrency: bound,
  publishTimeoutMs: bound,
  client: { skip: CLIENT },
  logger: { skip: LOGGER },
};
const serviceBus: Record<keyof Required<ServiceBusOptions>, Case> = {
  connectionString: credential,
  adminConnectionString: credential,
  defaultQueue: text('orders'),
  replyTopic: text('replies'),
  retryOptions: { kind: 'object', accept: optional, control: { maxRetries: 0 } },
  dataPlaneEvidenceMs: { kind: 'timerMs', accept: optional, control: 5 },
  publishTimeoutMs: bound,
  maxConcurrentCalls: bound,
  consumerRetry: retry,
  client: { skip: CLIENT },
  logger: { skip: LOGGER },
};

const brokers = [
  ['redis-streams', RedisStreamsBroker, redis],
  ['rabbitmq', RabbitMqBroker, rabbit],
  ['nats', NatsBroker, nats],
  ['kafka', KafkaBroker, kafka],
  ['pubsub', GcpPubSubBroker, pubsub],
  ['service-bus', ServiceBusBroker, serviceBus],
] as const;

for (const [broker, Broker, table] of brokers) {
  cases<Record<string, unknown>>(
    `${Broker.name} options`,
    table as Record<string, Case>,
    (key, value) => new Broker(runtime, serializer, { [key]: value }),
  );
  // The plugin refuses the same values when it is called, not at start(). These it has no option for.
  const {
    logger: _logger,
    connectionErrorReporter: _reporter,
    dataPlaneEvidenceMs: _evidence,
    ...own
  } = table as Record<string, Case>;
  cases<Record<string, unknown>>(`MessagingPlugin options for ${broker}`, own, (key, value) =>
    MessagingPlugin({ broker, [key]: value } as unknown as MessagingPluginOptions),
  );
  it(`${Broker.name} refuses options that are no object`, () => {
    expect(() => new Broker(runtime, serializer, null as never)).toThrow("'options' must be");
  });
}

it.each([
  ['streamSubjects', () => new NatsBroker(runtime, serializer, { streamSubjects: [] })],
  ['brokers', () => new KafkaBroker(runtime, serializer, { brokers: [] })],
])('an empty %s list is refused', (name, build) => {
  expect(build).toThrow(RangeError);
  expect(build).toThrow(name);
});

cases<ServiceBusRetryOptions>(
  'ServiceBusBroker retryOptions',
  {
    mode: { kind: 'oneOf', accept: optional, control: 'exponential' },
    maxRetries: {
      kind: 'number',
      accept: ['undefined', 'Infinity'],
      control: 0,
    },
    retryDelayInMs: { kind: 'number', accept: optional, control: 1.5 },
    maxRetryDelayInMs: { kind: 'number', accept: ['undefined', 'Infinity'], control: Infinity },
    timeoutInMs: { kind: 'number', accept: optional, control: 0 },
  },
  (key, value) => new ServiceBusBroker(runtime, serializer, { retryOptions: { [key]: value } }),
);

it('ServiceBusBroker refuses a negative or fractional retry count', () => {
  for (const maxRetries of [-1, 1.5]) {
    const build = (): unknown =>
      new ServiceBusBroker(runtime, serializer, { retryOptions: { maxRetries } });
    expect(build).toThrow(RangeError);
  }
});

const entry = { topic: 'orders', handler: () => {} };

cases<MessagingCommonOptions & { broker: unknown }>(
  'MessagingPlugin options',
  {
    broker: { kind: 'oneOf', accept: optional, control: 'memory' },
    // Text that is no capability name is refused by the token's own check.
    name: text('background'),
    serializer: { kind: 'object', accept: optional, control: new JsonSerializer() },
    tracing: { kind: 'boolean', accept: optional, control: false },
    subscriptions: { skip: 'See "declared entries".' },
    behaviors: { skip: 'See "declared entries".' },
    chainReadyTimeoutMs: { skip: 'See "refused when the plugin registers".' },
    drainTimeoutMs: { kind: 'timerMs', accept: ['undefined', 'zero'], control: 0 },
    outbox: { kind: 'object', accept: optional, control: { store: () => ({}) } },
    inbox: { kind: 'object', accept: optional, control: { store: () => ({}) } },
  },
  (key, value) => MessagingPlugin({ [key]: value }),
);

it.each<[string, object]>([
  ['consumerRetry.maxAttempts', { broker: 'nats', consumerRetry: { maxAttempts: null } }],
  ['consumerRetry.delaysMs', { broker: 'kafka', consumerRetry: { delaysMs: null } }],
  ['reconnect.maxAttempts', { broker: 'nats', reconnect: { maxAttempts: null } }],
  ['reconnect.waitMs', { broker: 'nats', reconnect: { waitMs: null } }],
  ['retry.retries', { broker: 'kafka', retry: { retries: null } }],
  ['retry.factor', { broker: 'kafka', retry: { factor: 2 } }],
  ['outbox.relay', { outbox: { store: {}, relay: null } }],
  ['outbox.health', { outbox: { store: {}, health: null } }],
  ['inbox.purge', { inbox: { store: {}, purge: null } }],
])('MessagingPlugin refuses a wrong %s at once', (name, options) => {
  expect(() => MessagingPlugin(options as MessagingPluginOptions)).toThrow(name);
});

it('a chainReadyTimeoutMs is refused when the plugin registers', async () => {
  for (const chainReadyTimeoutMs of [null, '60', -1]) {
    const options = { chainReadyTimeoutMs } as MessagingPluginOptions;
    const app = createApplication({ plugins: [RuntimePlugin(), MessagingPlugin(options)] });
    await expect(app.start()).rejects.toThrow('chainReadyTimeoutMs');
  }
});

describe('a client that lacks a method', () => {
  const methods = ['open', 'createSubscription', 'deleteSubscription', 'close'];

  it.each(['publish', ...methods])('Pub/Sub refuses one without %s', async (method) => {
    const client = { ...pubSubTransport().transport, [method]: undefined } as never;
    const broker = new GcpPubSubBroker(runtime, serializer, { client });
    await expect(broker.connect()).rejects.toThrow(`'client.${method}'`);
    expect(broker.isReady()).toBe(false);
  });

  it.each(['send', ...methods])('Service Bus refuses one without %s', async (method) => {
    const client = { ...serviceBusTransport().transport, [method]: undefined } as never;
    const broker = new ServiceBusBroker(runtime, serializer, { client });
    await expect(broker.connect()).rejects.toThrow(`'client.${method}'`);
    expect(broker.isReady()).toBe(false);
  });
});

it('MessagingPlugin refuses options that are no object', () => {
  expect(() => MessagingPlugin(null as never)).toThrow("'options' must be");
  expect(() => MessagingPlugin()).not.toThrow();
});

it.each(['serialize', 'deserialize'])('a serializer without %s is refused', (method) => {
  const partial = { serialize: () => '', deserialize: () => null, [method]: undefined };
  expect(() => MessagingPlugin({ serializer: partial as never })).toThrow(`serializer.${method}`);
});

describe('declared entries', () => {
  const badLists = refusedValues('functionList', ['undefined']).filter(
    ({ make }) => !Array.isArray(make()),
  );

  it('are given as lists', () => {
    for (const { label, make } of badLists) {
      const value = make() as never;
      expect(() => MessagingPlugin({ subscriptions: value }), label).toThrow("'subscriptions'");
      expect(() => MessagingPlugin({ behaviors: value }), label).toThrow("'behaviors'");
    }
  });

  it.each<[string, unknown]>([
    ['subscriptions[1]', null],
    ['subscriptions[1].topic', { ...entry, topic: ' ' }],
    ['subscriptions[1].topic', { ...entry, topic: 7 }],
    ['subscriptions[1].handler', { topic: 'orders' }],
    ['subscriptions[1].options', { ...entry, options: 'orders' }],
    ['subscriptions[1].options.queue', { ...entry, options: { queue: '' } }],
    ['subscriptions[1].options.queue', { ...entry, options: { queue: 'a\ud800' } }],
    ['subscriptions[1].options.fanOut', { ...entry, options: { fanOut: 'true' } }],
  ])('refuses %s, whether given or made by a factory', async (name, wrong) => {
    const definition = wrong as SubscriptionDefinition;
    expect(() => MessagingPlugin({ subscriptions: [entry, definition] })).toThrow(`'${name}'`);
    const app = createApplication({
      plugins: [RuntimePlugin(), MessagingPlugin({ subscriptions: [entry, () => definition] })],
    });
    await expect(app.start()).rejects.toThrow(`'${name}'`);
  });

  it.each(['redis-streams', 'rabbitmq', 'nats', 'kafka', 'pubsub', 'service-bus'] as const)(
    'refuse a defaultQueue for %s that is not well-formed text',
    (broker) => {
      const create = (defaultQueue: string): IPlugin =>
        MessagingPlugin({ broker, defaultQueue, projectId: 'p' } as MessagingPluginOptions);
      expect(() => create('a\ud800')).toThrow("'defaultQueue' must be well-formed Unicode text");
      expect(() => create('caf\u00e9')).not.toThrow();
    },
  );

  it('refuses a behaviour without handle, whether given or made by a factory', async () => {
    const wrong = {} as never;
    expect(() => MessagingPlugin({ behaviors: [wrong] })).toThrow("'behaviors[0].handle'");
    const app = createApplication({
      plugins: [RuntimePlugin(), MessagingPlugin({ behaviors: [() => wrong] })],
    });
    await expect(app.start()).rejects.toThrow("'behaviors[0].handle'");
  });

  it('take a function with a handle method that a factory returned, and refuse one without', async () => {
    const start = async (made: unknown): Promise<void> => {
      const app = createApplication({
        plugins: [RuntimePlugin(), MessagingPlugin({ behaviors: [() => made as never] })],
      });
      await app.start();
      await app.stop();
    };
    const handle = (_ctx: unknown, next: () => Promise<void>): Promise<void> => next();
    await expect(start(Object.assign((): void => {}, { handle }))).resolves.toBeUndefined();
    await expect(start(() => undefined)).rejects.toThrow("'behaviors[0].handle'");
  });

  it('take a class instance whose members are inherited', async () => {
    class Orders {
      seen: unknown[] = [];
      get topic(): string {
        return 'orders';
      }
      handler(message: unknown): void {
        this.seen.push(message);
      }
    }
    const orders = new Orders();
    const app = createApplication({
      plugins: [RuntimePlugin(), MessagingPlugin({ subscriptions: [orders] })],
    });
    await app.start();
    await app.services.get(CAPABILITIES.MESSAGING).publish('orders', 1);
    await vi.waitFor(() => expect(orders.seen).toEqual([1]));
    await app.stop();
  });
});

/** A custom broker that records what reaches it. */
function customBroker(over: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const subscription = { unsubscribe: () => Promise.resolve() };
  const record = (name: string, answer?: unknown) => (): Promise<never> => {
    calls.push(name);
    return Promise.resolve(answer as never);
  };
  const instance = {
    connect: () => Promise.resolve(),
    disconnect: () => Promise.resolve(),
    publish: record('publish'),
    subscribe: record('subscribe', subscription),
    subscribeBatch: record('subscribeBatch', subscription),
    request: record('request', 'reply'),
    respond: record('respond', subscription),
    ...over,
  } as unknown as ICustomMessageBroker;
  return { instance, calls };
}

/** Every broker, connected, with the calls that reached a custom one. */
const callers: [string, () => { broker: MessageBrokerAdapter; calls: string[] }][] = [
  ['InMemoryBroker', () => ({ broker: new InMemoryBroker(runtime, serializer), calls: [] })],
  [
    'a custom broker',
    () => {
      const { instance, calls } = customBroker();
      return { broker: asBrokerAdapter(instance), calls };
    },
  ],
  ...(
    [
      [RedisStreamsBroker, () => ({ client: new FakeRedisStreamsClient({ now: () => 0 }) })],
      [RabbitMqBroker, () => ({ client: new FakeAmqpConnection() })],
      [
        NatsBroker,
        () => ({ client: new FakeJetStream(clockRuntime().runtime, { subjects: ['>'] }).client }),
      ],
      [KafkaBroker, () => ({ client: new FakeKafkaCluster({ t: 1 }).client })],
      [GcpPubSubBroker, () => ({ client: pubSubTransport().transport })],
      [ServiceBusBroker, () => ({ client: serviceBusTransport().transport })],
    ] as const
  ).map(([Broker, options]): (typeof callers)[number] => [
    Broker.name,
    () => ({
      broker: new Broker(clockRuntime().runtime, serializer, options() as never),
      calls: [],
    }),
  ]),
];

describe.each(callers)('subscribing and asking on %s', (_name, make) => {
  const handler = (): void => {};

  it('takes a queue that is a non-blank string and fanOut that is true', async () => {
    const { broker, calls } = make();
    await broker.connect();
    const wrong: [string, unknown][] = [
      ['options', null],
      ['options', 'orders'],
      ['queue', ''],
      ['queue', ' '],
      ['queue', 'a\ud800'],
      ['queue', 7],
      ['queue', null],
      ['fanOut', 'true'],
      ['fanOut', 1],
      ['fanOut', false],
    ];
    for (const [key, value] of wrong) {
      const options = (key === 'options' ? value : { [key]: value }) as never;
      const subscribeBatch = broker.subscribeBatch!.bind(broker);
      await expect(broker.subscribe('t', handler, options)).rejects.toThrow(key);
      await expect(broker.respond('t', handler, options)).rejects.toThrow(key);
      await expect(subscribeBatch('t', handler, options)).rejects.toThrow(
        key === 'options' ? /options/ : key,
      );
    }
    expect(calls).toEqual([]);
  });

  it('takes a request bound that a timer accepts, and sends nothing otherwise', async () => {
    const { broker, calls } = make();
    await broker.connect();
    for (const { label, make: value } of refusedValues('timerMs', ['undefined'])) {
      const options = { timeoutMs: value() } as never;
      await expect(broker.request('t', 1, options), label).rejects.toThrow("'timeoutMs'");
    }
    await expect(broker.request('t', 1, null as never)).rejects.toThrow("'options'");
    expect(calls).toEqual([]);
  });

  it('refuses a blank topic', async () => {
    const { broker } = make();
    await broker.connect();
    await expect(broker.publish(' ', 1)).rejects.toThrow(TypeError);
    await expect(broker.subscribe('\t', handler)).rejects.toThrow(TypeError);
  });
});

describe('a custom broker', () => {
  const build = (instance: unknown): IPlugin =>
    MessagingPlugin({ broker: 'custom', instance: instance as ICustomMessageBroker });

  it('may be a function that carries the methods', async () => {
    const { instance } = customBroker({});
    const app = createApplication({
      plugins: [RuntimePlugin(), build(Object.assign((): void => {}, instance))],
    });
    await expect(app.start()).resolves.toBeDefined();
    await app.stop();
    expect(() => build(() => {})).toThrow("'instance.");
  });

  it('has every method of the contract', () => {
    for (const { label, make } of refusedValues('object', ['undefined', 'null'])) {
      expect(() => build(make()), label).toThrow("'instance'");
    }
    for (const method of ['connect', 'disconnect', 'publish', 'subscribe', 'request', 'respond']) {
      const { instance } = customBroker({ [method]: undefined });
      expect(() => build(instance), method).toThrow(`instance.${method}`);
    }
    for (const method of [
      'subscribeBatch',
      'publishWithHeaders',
      'requestWithHeaders',
      'drain',
      'isHealthy',
    ]) {
      expect(() => build(customBroker({ [method]: 'yes' }).instance), method).toThrow(
        `instance.${method}`,
      );
      expect(() => build(customBroker({ [method]: undefined }).instance)).not.toThrow();
    }
  });

  it('may keep a field named isReady, which the contract does not have', () => {
    const { instance } = customBroker({ isReady: true });
    expect(() => build(instance)).not.toThrow();
    expect(asBrokerAdapter(instance).isReady()).toBe(false);
  });

  const odd: [string, () => unknown][] = [
    ['text', () => 'false'],
    ['a number', () => 1],
    ['null', () => null],
    ['a promise', () => Promise.resolve(true)],
    ['a promise that rejects', () => Promise.reject(new Error('down'))],
  ];

  it.each(odd)('is not ready when isReady answers %s, and that is said once', (_label, make) => {
    const warn = vi.fn();
    const adapter = asBrokerAdapter(customBroker({ isReady: make }).instance, warn);
    expect([adapter.isReady(), adapter.isReady()]).toEqual([false, false]);
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('instance.isReady'));
  });

  it.each<[unknown, boolean | undefined]>([
    [true, true],
    [false, false],
    [undefined, undefined],
    ['true', false],
    [1, false],
    [null, false],
  ])('whose isHealthy answers %j is reachable: %s', async (answer, reachable) => {
    const { instance } = customBroker({ isHealthy: () => Promise.resolve(answer) });
    // Without a warning sink the answer still counts.
    await expect(asBrokerAdapter(instance).reachability()).resolves.toBe(reachable);
  });

  it('reads isReady and isHealthy on the instance', async () => {
    class Linked {
      linked = true;
      isReady(): boolean {
        return this.linked;
      }
      isHealthy(): Promise<boolean> {
        return Promise.resolve(this.linked);
      }
    }
    const instance = Object.assign(new Linked(), customBroker().instance);
    const adapter = asBrokerAdapter(instance);
    expect(adapter.isReady()).toBe(true);
    await expect(adapter.reachability()).resolves.toBe(true);
  });

  it('that answers odd values is down in the health report', async () => {
    const { instance } = customBroker({ isHealthy: () => Promise.resolve('yes') });
    const app = createApplication({ plugins: [RuntimePlugin(), build(instance)] });
    await app.start();
    const indicators = app.services.getAll(CAPABILITIES.HEALTH_INDICATOR) as unknown as {
      check: HealthIndicatorFn;
    }[];
    const answers = await Promise.all(indicators.map((indicator) => indicator.check()));
    expect(answers).toContainEqual(expect.objectContaining({ status: 'down' }));
    await app.stop();
  });
});

describe('EventsMessagingBridge', () => {
  cases<EventsMessagingBridgeOptions>(
    'options',
    {
      eventTypes: { kind: 'textList', accept: ['empty list'], control: ['order.placed'] },
      token: text('messaging.background'),
      topicMapping: { kind: 'func', accept: optional, control: (type: string) => type },
      errorHandler: { kind: 'func', accept: optional, control: () => {} },
    },
    (key, value) => EventsMessagingBridge({ eventTypes: ['a'], [key]: value }),
  );

  it('forwards at least one event type', () => {
    expect(() => EventsMessagingBridge({ eventTypes: [] })).toThrow(RangeError);
    expect(() => EventsMessagingBridge(null as never)).toThrow("'options'");
  });

  /** Runs one event through a bridge. @returns What was published and logged */
  async function forward(options: Partial<EventsMessagingBridgeOptions>) {
    const published: string[] = [];
    const logged: string[] = [];
    let handle: ((event: IDomainEvent<unknown>) => Promise<void>) | undefined;
    const services: Record<string, unknown> = {
      logger: { error: (line: string) => void logged.push(line) },
      [CAPABILITIES.EVENTS]: {
        subscribe: (_type: string, handler: typeof handle) => {
          handle = handler;
          return () => {};
        },
      },
      [CAPABILITIES.MESSAGING]: {
        publish: (topic: string) => {
          published.push(topic);
          return Promise.resolve();
        },
      },
    };
    await EventsMessagingBridge({ eventTypes: ['a'], ...options }).register({
      services: { has: (key: string) => key in services, get: (key: string) => services[key] },
      lifecycle: { onClose: () => {} },
    } as unknown as IPluginContext);
    await handle!({ id: '1', type: 'a', occurredOn: new Date(0), data: {} });
    await new Promise((resolve) => setTimeout(resolve, 0));
    return { published, logged };
  }

  it('publishes to the topic its mapping names, on the options object', async () => {
    const options = {
      prefix: 'events.',
      topicMapping(type: string): string {
        return `${this.prefix}${type}`;
      },
    };
    expect(await forward(options)).toEqual({ published: ['events.a'], logged: [] });
  });

  it.each<[string, () => unknown]>([
    ['nothing', () => undefined],
    ['blank text', () => ' '],
    ['a promise', () => Promise.reject(new Error('later'))],
  ])('publishes nothing when the mapping answers %s', async (_label, answer) => {
    const errorHandler = vi.fn();
    const { published } = await forward({ topicMapping: answer as never, errorHandler });
    expect(published).toEqual([]);
    expect(errorHandler).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: expect.stringContaining('topicMapping') }),
      'a',
    );
  });

  it.each<[string, () => unknown]>([
    [
      'throws',
      () => {
        throw new Error('handler broke');
      },
    ],
    ['rejects', () => Promise.reject(new Error('handler broke'))],
  ])('logs an errorHandler that %s', async (_label, errorHandler) => {
    const { logged } = await forward({
      topicMapping: () => '',
      errorHandler: errorHandler as () => void,
    });
    expect(logged).toEqual([expect.stringContaining('handler broke')]);
  });
});

describe('an integration event', () => {
  const event = (over: object) =>
    defineIntegrationEvent<unknown>({
      type: 'order.placed',
      version: 1,
      topic: 'order.placed.v1',
      parse: (value) => value,
      ...over,
    });
  const envelope = {
    id: '1',
    type: 'order.placed',
    version: 1,
    occurredAt: new Date(0).toISOString(),
    data: {},
  };

  it('whose parse answers a promise is refused like one that does not parse', async () => {
    const handler = vi.fn();
    const contract = event({ parse: () => Promise.reject(new Error('later')) });
    const definition = onIntegrationEvent(contract, handler) as SubscriptionDefinition;
    await expect(definition.handler(envelope, { topic: contract.topic })).rejects.toMatchObject({
      reason: 'parse',
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it('whose orderingKey answers a promise is not published', async () => {
    const { instance, calls } = customBroker();
    const contract = event({ orderingKey: () => Promise.reject(new Error('later')) });
    await expect(publishIntegrationEvent(runtime, instance, contract, {})).rejects.toThrow(
      'orderingKey',
    );
    expect(calls).toEqual([]);
  });
});
