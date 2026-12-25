/**
 * A logger that throws loses its line and nothing else, at the calls that had
 * no guard of their own. Kafka's cases are in `kafka-broker.test.ts`.
 */
import { EventEmitter } from 'node:events';
import process from 'node:process';
import { describe, expect, it, vi } from 'vitest';
import type { ILogger } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { createMockPlugin } from '@setu-ts/testing';

import { MessagingPlugin } from '../../src/index.ts';
import { InMemoryBroker } from '../../src/brokers/in-memory-broker.ts';
import { NatsBroker } from '../../src/brokers/nats-broker.ts';
import { adaptPubSubModule, GcpPubSubBroker } from '../../src/brokers/pubsub-broker.ts';
import type { PubSubSdkModule } from '../../src/brokers/pubsub-broker.ts';
import { RabbitMqBroker } from '../../src/brokers/rabbitmq-broker.ts';
import { RedisStreamsBroker } from '../../src/brokers/redis-streams-broker.ts';
import { adaptServiceBusModule } from '../../src/brokers/service-bus-broker.ts';
import { OutboxService } from '../../src/outbox/outbox-service.ts';
import { resolveOutboxOptions } from '../../src/outbox/options.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';
import { flushCloud, pubSubTransport } from '../fixtures/cloud-transports.ts';
import { FakeAmqpConnection } from '../fixtures/fake-amqplib-client.ts';
import { FakeRedisStreamsClient } from '../fixtures/fake-ioredis-client.ts';
import { FakeNatsConnection } from '../fixtures/fake-nats-client.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { outboxHarness } from '../fixtures/outbox.ts';
import { serviceBusSdk } from '../fixtures/service-bus-sdk.ts';

/** Throws on every line, and counts them so a test can tell one was written. */
function throwingLogger() {
  const write = vi.fn((_message: string): void => {
    throw new Error('sink closed');
  });
  return { error: write, warn: write, info: write, write };
}

/** Runs `work` and returns the rejections nothing handled. */
async function unhandledDuring(work: () => Promise<void>): Promise<unknown[]> {
  const unhandled: unknown[] = [];
  const record = (reason: unknown): void => void unhandled.push(reason);
  process.on('unhandledRejection', record);
  try {
    await work();
    // Node reports one after the microtasks of the turn it happened in.
    await new Promise((resolve) => setTimeout(resolve, 10));
  } finally {
    process.off('unhandledRejection', record);
  }
  return unhandled;
}

describe('a log method that is async and rejects', () => {
  const rejecting = () => vi.fn(() => Promise.reject(new Error('sink closed')));

  it("is contained for the in-memory broker's warning", async () => {
    const warn = rejecting();
    const broker = new InMemoryBroker(createFakeRuntime(), new JsonSerializer(), { warn });
    await broker.connect();
    const unhandled = await unhandledDuring(async () => {
      await broker.respond('t', () => Promise.resolve(1), { fanOut: true });
    });
    await broker.disconnect();
    expect(warn).toHaveBeenCalledOnce();
    expect(unhandled).toEqual([]);
  });

  it("is contained for the plugin's Redis connection errors", async () => {
    const events = new EventEmitter();
    const client = Object.assign(new FakeRedisStreamsClient(), {
      on: (event: string, listener: (...args: unknown[]) => void) => events.on(event, listener),
    });
    const warn = rejecting();
    const debug = rejecting();
    const info = rejecting();
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        createMockPlugin({ name: 'logger', service: { warn, debug, info, error: warn } }),
        MessagingPlugin({ broker: 'redis-streams', client }),
      ],
    });
    // The kernel's own `info` lines are not guarded here: only this window is.
    info.mockImplementation(() => Promise.resolve() as Promise<never>);
    await app.start();
    info.mockImplementation(() => Promise.reject(new Error('sink closed')));
    const unhandled = await unhandledDuring(() => {
      events.emit('error', new Error('refused'));
      events.emit('error', new Error('refused'));
      events.emit('ready');
      return Promise.resolve();
    });
    info.mockImplementation(() => Promise.resolve() as Promise<never>);
    await app.stop();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('connection error: '),
      expect.anything(),
    );
    expect(debug).toHaveBeenCalledOnce();
    expect(unhandled).toEqual([]);
  });
});

async function flush(): Promise<void> {
  for (let n = 0; n < 200; n++) await Promise.resolve();
}

describe('Redis Streams with a logger that throws', () => {
  async function connected() {
    const clock = clockRuntime();
    const client = new FakeRedisStreamsClient({ now: clock.runtime.hrtime });
    const logger = throwingLogger();
    const broker = new RedisStreamsBroker(clock.runtime, new JsonSerializer(), {
      client,
      logger,
      pollIntervalMs: 5,
      reclaimIntervalMs: 10,
      consumerRetry: {
        maxAttempts: 2,
        delaysMs: [20],
        isRetryable: () => {
          throw new Error('classifier broke');
        },
      },
    });
    await broker.connect();
    const deadLetters = () =>
      client.calls.filter(
        (call) => call.method === 'xadd' && call.args[0] === 't.dead.messaging-consumers',
      );
    return { clock, client, broker, logger, deadLetters };
  }

  const FAILING = {
    subscribe: (broker: RedisStreamsBroker, handler: () => void) => broker.subscribe('t', handler),
    subscribeBatch: (broker: RedisStreamsBroker, handler: () => void) =>
      broker.subscribeBatch('t', handler, { maxSize: 1 }),
  };

  it.each(Object.keys(FAILING) as (keyof typeof FAILING)[])(
    '%s retries a failed message, then dead-letters it',
    async (kind) => {
      const { clock, client, broker, logger, deadLetters } = await connected();
      const handler = vi.fn(() => {
        throw new Error('handler failed');
      });
      await FAILING[kind](broker, handler);
      await broker.publish('t', 1);
      await clock.advance(5);
      expect(handler).toHaveBeenCalledOnce();
      expect(deadLetters()).toHaveLength(0);
      await clock.advance(30);
      expect(handler).toHaveBeenCalledTimes(2);
      expect(deadLetters()).toHaveLength(1);
      expect(await client.xpending('t', 'messaging-consumers', '-', '+', '10')).toEqual([]);
      expect(logger.write).toHaveBeenCalled();
      await broker.disconnect();
    },
  );

  it.each(Object.keys(FAILING) as (keyof typeof FAILING)[])(
    '%s lets a disconnect finish past its drain limit',
    async (kind) => {
      const { clock, broker, logger } = await connected();
      const never = (): Promise<void> => new Promise(() => {});
      await FAILING[kind](broker, never);
      await broker.publish('t', 1);
      await clock.advance(5);
      const closed = vi.fn();
      const closing = broker.disconnect().then(closed);
      await flush();
      expect(closed).not.toHaveBeenCalled();
      await clock.advance(5000);
      await closing;
      expect(logger.write).toHaveBeenCalledWith(expect.stringContaining('drain timed out'));
    },
  );
});

describe('RabbitMQ with a logger that throws', () => {
  it('connects and subscribes over a client without confirms or prefetch', async () => {
    const client = new FakeAmqpConnection({ withoutConfirmChannel: true });
    const channel = await client.createChannel();
    Object.defineProperty(channel, 'prefetch', { value: undefined });
    const logger = throwingLogger();
    const broker = new RabbitMqBroker(createFakeRuntime(), new JsonSerializer(), {
      client,
      logger,
      consumerRetry: false,
    });
    await broker.connect();
    const received = vi.fn();
    await broker.subscribe('t', received);
    expect(logger.write).toHaveBeenCalledWith(expect.stringContaining('NOT confirmed'));
    expect(logger.write).toHaveBeenCalledWith(expect.stringContaining('no prefetch()'));
    await channel.deliver('1');
    expect(received).toHaveBeenCalledOnce();
    await broker.disconnect();
  });

  it('opens a new channel after a channel error', async () => {
    const clock = clockRuntime();
    const client = new FakeAmqpConnection({ distinctChannels: true });
    const logger = throwingLogger();
    const broker = new RabbitMqBroker(clock.runtime, new JsonSerializer(), { client, logger });
    await broker.connect();
    await broker.subscribe('t', () => {}, { queue: 'q' });
    const failed = client.channels[0]!;
    expect(() => failed.emitError(new Error('PRECONDITION_FAILED'))).not.toThrow();
    await clock.advance(500);
    await flush();
    expect(logger.write).toHaveBeenCalledWith(expect.stringContaining('channel error'));
    const fresh = client.channels.at(-1)!;
    expect(fresh).not.toBe(failed);
    expect(fresh.calls.filter((call) => call.method === 'consume')).toHaveLength(1);
    await broker.disconnect();
  });
});

describe('NATS with a logger that throws', () => {
  it('publishes a message whose headers it has to drop', async () => {
    const client = new FakeNatsConnection();
    const logger = throwingLogger();
    const broker = new NatsBroker(createFakeRuntime(), new JsonSerializer(), { client, logger });
    await broker.connect();
    await broker.publishWithHeaders('orders', { id: 1 }, { traceparent: '00-t' });
    expect(logger.write).toHaveBeenCalledWith(expect.stringContaining('headers'));
    await broker.disconnect();
  });
});

describe('Service Bus with a logger that throws', () => {
  it('reports a receiver error to the broker without rejecting into the SDK', async () => {
    const sdk = serviceBusSdk();
    const logger = throwingLogger();
    const transport = adaptServiceBusModule(sdk.module, {
      connectionString: 'Endpoint=sb://demo/',
      adminConnectionString: 'Endpoint=sb://demo/',
      logger,
    });
    const onReceiveError = vi.fn();
    await transport.open('t', 's', () => {}, { onReceiveError });
    const { processError } = sdk.subscribe.mock.calls[0]![0];
    const error = new Error('link detached');
    await expect(
      processError({
        error,
        errorSource: 'receive',
        entityPath: 't',
        fullyQualifiedNamespace: 'demo',
        identifier: 'r1',
      }),
    ).resolves.toBeUndefined();
    expect(onReceiveError).toHaveBeenCalledWith(error, 'receive');
    expect(logger.write).toHaveBeenCalledOnce();
  });
});

describe('Pub/Sub with a logger that throws', () => {
  it('contains a subscription error event', async () => {
    const subscription = Object.assign(new EventEmitter(), { close: () => Promise.resolve() });
    const module = {
      PubSub: class {
        topic() {
          return { createSubscription: () => Promise.resolve([subscription]) };
        }
        subscription() {
          return subscription;
        }
      },
    } as unknown as PubSubSdkModule;
    const logger = throwingLogger();
    const transport = adaptPubSubModule(module, { projectId: 'p', logger });
    await transport.open('t', 's', () => {});
    expect(() => subscription.emit('error', { code: 7 })).not.toThrow();
    expect(logger.write).toHaveBeenCalledOnce();
  });

  it('nacks a reply it cannot decode', async () => {
    const clock = clockRuntime();
    const { transport, opens } = pubSubTransport();
    const logger = throwingLogger();
    const broker = new GcpPubSubBroker(clock.runtime, new JsonSerializer(), {
      client: transport,
      logger,
    });
    await broker.connect();
    const reply = expect(broker.request('svc', 1, { timeoutMs: 1000 })).rejects.toThrow();
    await flushCloud();
    const inbox = opens.find((opened) => opened.name.startsWith('rr-inbox-'))!;
    const nack = vi.fn();
    inbox.deliver({ payload: 'not-json', ack: vi.fn(), nack });
    await flushCloud();
    expect(nack).toHaveBeenCalledOnce();
    expect(logger.write).toHaveBeenCalledWith(expect.stringContaining('deserialization'));
    await clock.advance(1000);
    await reply;
    await broker.disconnect();
  });
});

describe('the outbox with a logger that throws', () => {
  it('contains the failure of a dispatched sweep', async () => {
    const base = await outboxHarness();
    const logger = throwingLogger();
    const service = new OutboxService({
      runtime: base.clock.runtime,
      broker: base.broker,
      options: resolveOutboxOptions({
        store: base.store,
        background: () => {
          throw new Error('hook broke');
        },
      }),
      logger: () => logger as unknown as ILogger,
    });
    service.activate({ kind: 'single', store: base.store });
    expect(() => service.dispatch()).not.toThrow();
    expect(logger.write).toHaveBeenCalledOnce();
    await flush();
  });
});
