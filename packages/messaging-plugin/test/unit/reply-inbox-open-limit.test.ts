/**
 * Limits for a reply inbox that opens slowly: the open limit on Pub/Sub, NATS
 * and Kafka, the stop that no longer waits for kafkajs's group admins, and the
 * brokers that deliberately set no open limit. Every timer is hand-driven.
 */
import { httpStatusHintOf } from '@setu-ts/common';
import { describe, expect, it, vi } from 'vitest';
import {
  FakeKafkaAdmin,
  FakeKafkaConsumer,
  FakeKafkaFactory,
  unknownTopicError,
} from '../fixtures/fake-kafkajs-client.ts';
import {
  KafkaBroker,
  replyInboxOpenTimeoutMs,
  resolveSubscribeRetry,
} from '../../src/brokers/kafka-broker.ts';
import { NatsBroker } from '../../src/brokers/nats-broker.ts';
import { GcpPubSubBroker } from '../../src/brokers/pubsub-broker.ts';
import type { IPubSubSubscription } from '../../src/brokers/pubsub-broker.ts';
import { RedisStreamsBroker } from '../../src/brokers/redis-streams-broker.ts';
import { ServiceBusBroker } from '../../src/brokers/service-bus-broker.ts';
import { REPLY_INBOX_OPEN_TIMEOUT_MS } from '../../src/brokers/inbox.ts';
import { ReplyInboxUnavailableError, RequestTimeoutError } from '../../src/errors.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';
import { flushCloud } from '../fixtures/cloud-transports.ts';
import { pubSubTransport, serviceBusTransport } from '../fixtures/cloud-transports.ts';
import { FakeHeaders, FakeJetStream } from '../fixtures/fake-jetstream.ts';
import { FakeRedisStreamsClient } from '../fixtures/fake-ioredis-client.ts';
import { FakeAmqpConnection } from '../fixtures/fake-amqplib-client.ts';
import { RabbitMqBroker, type RabbitMqOptions } from '../../src/index.ts';

const amqplib = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock('amqplib', () => ({ connect: amqplib.connect }));

/** What one broker arm of the table supplies to the shared assertions. */
interface Arm {
  readonly broker: {
    request(topic: string, message: unknown, options?: { timeoutMs: number }): Promise<unknown>;
    disconnect(): Promise<void>;
  };
  /** How many inbox opens the transport has begun. */
  opens(): number;
  /** Settles the abandoned open, and reports whether it was closed. */
  settleLate(): Promise<boolean>;
  /** Undoes anything the arm spied on shared prototypes. */
  restore(): void;
}

/** The publisher arm: its inbox's receiver never opens by itself. */
async function startPubSub(clock: ReturnType<typeof clockRuntime>): Promise<Arm> {
  const fake = pubSubTransport();
  const subscription = {
    close: vi.fn(async () => {}),
    created: true,
  } as unknown as IPubSubSubscription;
  const gate = Promise.withResolvers<IPubSubSubscription>();
  let opens = 0;
  fake.transport.open = () => {
    opens++;
    return gate.promise;
  };
  // As the real client: nothing can be deleted once it is closed.
  vi.mocked(fake.transport.deleteSubscription).mockRejectedValue(new Error('closed'));
  const broker = new GcpPubSubBroker(clock.runtime, new JsonSerializer(), {
    client: fake.transport,
    projectId: 'test-project',
  });
  await broker.connect();
  return {
    broker,
    opens: () => opens,
    settleLate: async () => {
      gate.resolve(subscription);
      await flushCloud();
      return vi.mocked(subscription.close).mock.calls.length > 0;
    },
    restore: () => {},
  };
}

/** The NATS arm: its inbox's consumer is never created by itself. */
async function startNats(clock: ReturnType<typeof clockRuntime>): Promise<Arm> {
  const server = new FakeJetStream(clock.runtime, { subjects: ['>'] });
  const broker = new NatsBroker(clock.runtime, new JsonSerializer(), {
    client: server.client,
    headersFactory: () => new FakeHeaders(),
  });
  await broker.connect();
  const jsm = await server.client.fakeJetstreamManager();
  const realAdd = jsm.consumers.add.bind(jsm);
  const gate = Promise.withResolvers<{ name: string }>();
  let opens = 0;
  const add = vi.spyOn(jsm.consumers, 'add').mockImplementation((stream, config) => {
    opens++;
    // Only the first open is held; later ones open like on a healthy broker.
    return opens === 1 ? gate.promise : realAdd(stream, config);
  });
  return {
    broker,
    opens: () => opens,
    settleLate: async () => {
      // The abandoned open answers: the consumer it asked for is made on the
      // server, and the inbox it then produces is closed from the retirement.
      const config = add.mock.calls[0]![1];
      await realAdd('MESSAGING', config);
      gate.resolve({ name: config.name });
      await flushCloud();
      return server.deleted.length > 0;
    },
    restore: () => add.mockRestore(),
  };
}

/** The Kafka arm: its inbox's subscribe never answers by itself. */
async function startKafka(clock: ReturnType<typeof clockRuntime>): Promise<Arm> {
  const factory = new FakeKafkaFactory();
  const broker = new KafkaBroker(clock.runtime, new JsonSerializer(), { client: factory });
  await broker.connect();
  const originalSubscribe = FakeKafkaConsumer.prototype.subscribe;
  let opens = 0;
  let releaseFirst: (() => void) | undefined;
  const spy = vi.spyOn(FakeKafkaConsumer.prototype, 'subscribe').mockImplementation(async function (
    this: FakeKafkaConsumer,
    options: { topic: string },
  ) {
    if (options.topic !== 'messaging.replies') {
      return await originalSubscribe.call(this, options);
    }
    opens++;
    if (opens === 1) {
      return await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
    }
    return await originalSubscribe.call(this, options);
  } as typeof originalSubscribe);
  const inboxGroup = (): string | undefined =>
    factory.groupIds.find((name) => name.startsWith('rr-inbox-'));
  return {
    broker,
    opens: () => opens,
    settleLate: async () => {
      releaseFirst?.();
      await flushCloud();
      const group = inboxGroup();
      if (group === undefined) return false;
      return factory
        .consumer({ groupId: group })
        .calls.some((call) => call.method === 'disconnect');
    },
    restore: () => spy.mockRestore(),
  };
}

describe('a reply inbox whose open never settles', () => {
  const kafkaLimit = replyInboxOpenTimeoutMs(resolveSubscribeRetry(undefined));

  it.each([
    {
      name: 'Pub/Sub',
      limit: REPLY_INBOX_OPEN_TIMEOUT_MS,
      bound: 5_000,
      refusal: `Cannot open the reply inbox "messaging.replies": it did not open within ${REPLY_INBOX_OPEN_TIMEOUT_MS} ms`,
      start: startPubSub,
    },
    {
      name: 'NATS',
      limit: REPLY_INBOX_OPEN_TIMEOUT_MS,
      bound: 5_000,
      refusal: `Cannot open the reply inbox "rr.inbox": it did not open within ${REPLY_INBOX_OPEN_TIMEOUT_MS} ms`,
      start: startNats,
    },
    {
      name: 'Kafka',
      limit: kafkaLimit,
      bound: 10_000,
      refusal: `Cannot open the reply inbox "messaging.replies": it did not open within ${kafkaLimit} ms`,
      start: startKafka,
    },
  ] as const)(
    '$name bounds the open, the stop, and closes a late open',
    async ({ limit, bound, refusal, start }) => {
      const clock = clockRuntime();
      const { broker, opens, settleLate, restore } = await start(clock);
      let stopped: Promise<boolean> | undefined;
      const stop = (): Promise<boolean> =>
        (stopped ??= broker.disconnect().then(
          () => true,
          () => false,
        ));
      try {
        const refused = broker
          .request('price', {}, { timeoutMs: 10 * limit })
          .catch((error: unknown) => error);
        await flushCloud();
        expect(opens()).toBe(1);
        await clock.advance(limit);
        const error = (await refused) as Error;
        expect(error).toBeInstanceOf(ReplyInboxUnavailableError);
        expect(error.message).toBe(refusal);
        expect(httpStatusHintOf(error)).toEqual({
          status: 503,
          title: 'Service Unavailable',
          detail: 'The reply inbox did not open in time; the request was not sent.',
        });
        // The next request opens a new inbox.
        const fresh = broker
          .request('price', {}, { timeoutMs: 10 * limit })
          .catch((error: unknown) => error);
        await flushCloud();
        expect(opens()).toBe(2);
        void fresh;

        // disconnect() ends at the stated wait, and not later.
        let done = false;
        void stop().then(() => {
          done = true;
        });
        await flushCloud();
        await clock.advance(bound - 1);
        await flushCloud();
        expect(done).toBe(false);
        await clock.advance(1);
        await flushCloud();
        expect(done).toBe(true);

        // The abandoned open, settling after the stop, is closed.
        expect(await settleLate()).toBe(true);
      } finally {
        restore();
        await clock.finish(stop());
      }
    },
  );
});

it('reports gateway timeout when Service Bus refuses the subscription', async () => {
  const clock = clockRuntime();
  const { transport } = serviceBusTransport();
  vi.mocked(transport.createSubscription).mockRejectedValueOnce(new Error('Manage required'));
  const broker = new ServiceBusBroker(clock.runtime, new JsonSerializer(), { client: transport });
  await broker.connect();
  try {
    const error = await broker.request('price', {}).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(ReplyInboxUnavailableError);
    expect(httpStatusHintOf(error)?.status).toBe(503);
    expect(transport.send).not.toHaveBeenCalled();
  } finally {
    await clock.finish(broker.disconnect());
  }
});

describe('the open limit a Kafka broker gives its reply inbox', () => {
  it.each([
    { label: 'defaults', retry: undefined, expected: 48_600 },
    { label: 'retries 0', retry: { retries: 0 }, expected: 30_000 },
    {
      label: 'retries beyond the walk',
      retry: { retries: Number.MAX_SAFE_INTEGER },
      expected: 2_147_483_647,
    },
    { label: 'initialRetryTime 0', retry: { initialRetryTime: 0 }, expected: 30_000 },
    { label: 'multiplier 1', retry: { multiplier: 1 }, expected: 33_000 },
    {
      label: 'initialRetryTime above maxRetryTime',
      retry: { initialRetryTime: 60_000, maxRetryTime: 30_000 },
      expected: 390_000,
    },
    {
      label: 'a fractional multiplier',
      retry: { retries: 3, initialRetryTime: 1, multiplier: 1.5 },
      expected: 30_010,
    },
    { label: 'maxRetryTime 0', retry: { maxRetryTime: 0 }, expected: 30_600 },
  ] as const)('$label gives $expected ms', ({ retry, expected }) => {
    expect(replyInboxOpenTimeoutMs(resolveSubscribeRetry(retry))).toBe(expected);
  });

  it('covers the waits of a topic known only at the last allowed attempt', async () => {
    const clock = clockRuntime();
    const factory = new FakeKafkaFactory();
    const broker = new KafkaBroker(clock.runtime, new JsonSerializer(), {
      client: factory,
      // Waits: 20 s, then 40 s — together above the 30 s shared bound.
      retry: { retries: 2, initialRetryTime: 20_000, multiplier: 2, maxRetryTime: 60_000 },
      logger: { error: vi.fn(), warn: vi.fn() },
    });
    await broker.connect();
    await broker.respond('price', () => 7);
    const originalSubscribe = FakeKafkaConsumer.prototype.subscribe;
    let attempts = 0;
    const spy = vi
      .spyOn(FakeKafkaConsumer.prototype, 'subscribe')
      .mockImplementation(async function (this: FakeKafkaConsumer, options: { topic: string }) {
        if (options.topic !== 'messaging.replies') {
          return await originalSubscribe.call(this, options);
        }
        attempts++;
        // The topic is known only at the last attempt the budget allows.
        if (attempts < 3) throw unknownTopicError();
        return await originalSubscribe.call(this, options);
      } as typeof originalSubscribe);
    try {
      const request = broker.request('price', {}, { timeoutMs: 200_000 });
      await expect(clock.finish(request, 200_000)).resolves.toBe(7);
      expect(attempts).toBe(3);
    } finally {
      spy.mockRestore();
      await clock.finish(broker.disconnect());
    }
  });
});

describe('the group admin step of a Kafka stop', () => {
  it('is bounded, and still closes an admin whose connect settles later', async () => {
    const clock = clockRuntime();
    const factory = new FakeKafkaFactory();
    // The probe admin of connect() answers; the group admin never connects.
    const probeAdmin = new FakeKafkaAdmin();
    const groupAdmin = new FakeKafkaAdmin();
    let adminCalls = 0;
    vi.spyOn(factory, 'admin').mockImplementation(() => {
      adminCalls++;
      return adminCalls === 1 ? probeAdmin : groupAdmin;
    });
    const connectGate = Promise.withResolvers<void>();
    vi.spyOn(groupAdmin, 'connect').mockReturnValue(connectGate.promise);
    const broker = new KafkaBroker(clock.runtime, new JsonSerializer(), {
      client: factory,
      logger: { error: vi.fn(), warn: vi.fn() },
    });
    await broker.connect();
    // A subscription is opening while the stop begins.
    void broker
      .subscribe('orders', () => {}, { queue: 'workers' })
      .catch((error: unknown) => error);
    await flushCloud();
    const stopped = broker.disconnect();
    let done = false;
    void stopped.then(() => {
      done = true;
    });
    await flushCloud();
    await clock.advance(9_999);
    await flushCloud();
    expect(done).toBe(false);
    await clock.advance(1);
    await flushCloud();
    // The stop ends at the bound, without the connect.
    expect(done).toBe(true);
    // Once the connect settles, the admin is disconnected.
    const disconnect = vi.spyOn(groupAdmin, 'disconnect');
    connectGate.resolve();
    await flushCloud();
    expect(disconnect).toHaveBeenCalled();
    await clock.finish(stopped);
  });
});

describe('a Kafka broker that connects again after a stop that hit its bound', () => {
  it('keeps its new admin when the old group admin settles', async () => {
    const clock = clockRuntime();
    const factory = new FakeKafkaFactory();
    const [oldProbe, oldGroup, newProbe] = [
      new FakeKafkaAdmin(),
      new FakeKafkaAdmin(),
      new FakeKafkaAdmin(),
    ] as const;
    const admins = [oldProbe, oldGroup, newProbe];
    vi.spyOn(factory, 'admin').mockImplementation(() => admins.shift()!);
    const connecting = Promise.withResolvers<void>();
    vi.spyOn(oldGroup, 'connect').mockReturnValue(connecting.promise);
    const [oldProbeClosed, oldGroupClosed, newProbeClosed] = [oldProbe, oldGroup, newProbe].map(
      (admin) => vi.spyOn(admin, 'disconnect'),
    );
    const broker = new KafkaBroker(clock.runtime, new JsonSerializer(), {
      client: factory,
      logger: { error: vi.fn(), warn: vi.fn() },
    });
    await broker.connect();
    void broker.subscribe('orders', () => {}, { queue: 'workers' }).catch(() => {});
    await flushCloud();
    const stopped = broker.disconnect();
    await flushCloud();
    // The health client does not wait for the group admin.
    expect(oldProbeClosed).toHaveBeenCalledTimes(1);
    await clock.finish(stopped);
    await broker.connect();
    connecting.resolve();
    await flushCloud();
    expect(oldGroupClosed).toHaveBeenCalled();
    expect(newProbeClosed).not.toHaveBeenCalled();
    await clock.finish(broker.disconnect());
  });
});

describe('brokers that set no open timer', () => {
  it.each([
    {
      name: 'Redis',
      start: async (clock: ReturnType<typeof clockRuntime>) => {
        const client = new FakeRedisStreamsClient({ now: clock.runtime.hrtime });
        const broker = new RedisStreamsBroker(clock.runtime, new JsonSerializer(), {
          client,
          pollIntervalMs: 5,
        });
        await broker.connect();
        const create = client.xgroup.bind(client);
        const gated: typeof create = (...args) =>
          args[0] === 'CREATE' ? new Promise<never>(() => {}) : create(...args);
        vi.spyOn(client, 'xgroup').mockImplementation(gated);
        return broker;
      },
    },
    {
      name: 'RabbitMQ',
      start: async (clock: ReturnType<typeof clockRuntime>) => {
        const connection = new FakeAmqpConnection();
        amqplib.connect.mockImplementation(() => Promise.resolve(connection));
        const broker = new RabbitMqBroker(clock.runtime, new JsonSerializer(), {
          url: 'amqp://test',
        } as RabbitMqOptions);
        await broker.connect();
        const channel = connection.channels[0]!;
        vi.spyOn(channel, 'consume').mockImplementation(() => new Promise<never>(() => {}));
        return broker;
      },
    },
    {
      name: 'Service Bus',
      start: async (clock: ReturnType<typeof clockRuntime>) => {
        const fake = serviceBusTransport();
        const broker = new ServiceBusBroker(clock.runtime, new JsonSerializer(), {
          client: fake.transport,
        });
        await broker.connect();
        fake.transport.open = () => new Promise<never>(() => {});
        return broker;
      },
    },
  ] as const)('$name leaves its inbox open to the request deadline alone', async (arm) => {
    const clock = clockRuntime();
    const broker = await arm.start(clock);
    const first = broker.request('price', {}, { timeoutMs: 100 }).catch((error: unknown) => error);
    await flushCloud();
    await clock.advance(100);
    // The request's own deadline ended it; no open limit refused it.
    expect(await first).toBeInstanceOf(RequestTimeoutError);
    // Long past any conceivable limit, a later request is still only waiting
    // for the same open, and is ended by its deadline the same way.
    const second = broker.request('price', {}, { timeoutMs: 100 }).catch((error: unknown) => error);
    await flushCloud();
    await clock.advance(100);
    expect(await second).toBeInstanceOf(RequestTimeoutError);
    await clock.finish(broker.disconnect());
  });
});
