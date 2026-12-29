/** A `disconnect()` that overtakes a `connect()` still running, on the four brokers that had no guard of their own. */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  GcpPubSubBroker,
  NatsBroker,
  RedisStreamsBroker,
  ServiceBusBroker,
} from '../../src/index.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';
import { flushCloud } from '../fixtures/cloud-transports.ts';
import { FakeRedisStreamsClient } from '../fixtures/fake-ioredis-client.ts';
import type { FakeRedisOptions } from '../fixtures/fake-ioredis-client.ts';
import { FakeHeaders, FakeJetStream } from '../fixtures/fake-jetstream.ts';
import { serviceBusSdk } from '../fixtures/service-bus-sdk.ts';
import type { INatsConnection } from '../../src/interfaces/index.ts';

/**
 * What each lazily loaded module builds next, and what holds its load back.
 * Every test that uses a module sets these before it connects, so the mock
 * answers whichever way the module loader caches it.
 */
const state = vi.hoisted(() => ({
  redisGate: Promise.resolve(),
  makeRedis: (): object => ({}),
  pubsubGate: Promise.resolve(),
  makePubSub: (): object => ({}),
  serviceBusGate: Promise.resolve(),
  serviceBusModule: {} as object,
  connectNats: (): Promise<object> => Promise.resolve({}),
}));

/** Builds whatever the current test's Redis maker returns. */
function redisStub(): object {
  return state.makeRedis();
}

/** Builds whatever the current test's Pub/Sub maker returns. */
function pubsubStub(): object {
  return state.makePubSub();
}

vi.doMock('ioredis', async () => {
  await state.redisGate;
  return { Redis: redisStub };
});
vi.doMock('@google-cloud/pubsub', async () => {
  await state.pubsubGate;
  return { PubSub: pubsubStub, Duration: undefined };
});
vi.doMock('nats', () => ({
  connect: () => state.connectNats(),
  headers: () => new FakeHeaders(),
}));
vi.doMock('@azure/service-bus', async () => {
  await state.serviceBusGate;
  return state.serviceBusModule;
});

/** A module-built client whose `connect()` the test holds back. */
class HeldRedis extends FakeRedisStreamsClient {
  readonly events = new EventEmitter();
  readonly disconnect = vi.fn();
  readonly gate: Promise<void>;
  constructor(gate: Promise<void>, options: FakeRedisOptions = {}) {
    super(options);
    this.gate = gate;
  }
  override async connect(): Promise<void> {
    await this.gate;
    await super.connect();
  }
}

/** The least of the Pub/Sub SDK that construction and one subscribe need. */
class FakePubSubClient {
  close(): Promise<void> {
    return Promise.resolve();
  }
  topic(_name: string): object {
    return {
      createSubscription: (): Promise<unknown[]> => Promise.resolve([]),
    };
  }
  subscription(_name: string, _options?: object): object {
    const handlers = new Map<string, (value: unknown) => void>();
    return {
      on: (event: string, handler: (value: unknown) => void): void => {
        handlers.set(event, handler);
      },
      off: (event: string): void => {
        handlers.delete(event);
      },
      close: (): Promise<void> => Promise.resolve(),
    };
  }
}

describe('RedisStreamsBroker, disconnected while it connects', () => {
  it('closes the made client when the disconnect lands while it is being made', async () => {
    const clock = clockRuntime();
    const gate = Promise.withResolvers<void>();
    const events = new EventEmitter();
    const disconnect = vi.fn();
    const connect = vi.fn(() => Promise.resolve());
    const held = {
      on: events.on.bind(events),
      off: events.off.bind(events),
      disconnect,
      connect,
      quit: (): Promise<void> => Promise.resolve(),
    };
    const working = new FakeRedisStreamsClient({ now: clock.runtime.hrtime });
    let current: object = held;
    state.redisGate = gate.promise;
    state.makeRedis = (): object => current;

    const broker = new RedisStreamsBroker(clock.runtime, new JsonSerializer(), {
      url: 'redis://held',
    });
    const connecting = broker.connect();
    await flushCloud(); // the module load is held by the gate
    const closing = clock.finish(broker.disconnect());
    gate.resolve();
    await expect(connecting).rejects.toThrow(
      'RedisStreamsBroker was disconnected while it was connecting',
    );
    await closing;
    expect(connect).not.toHaveBeenCalled(); // no connection was opened for it
    expect(disconnect).toHaveBeenCalledOnce(); // force-closed
    expect(events.listenerCount('error')).toBe(1); // a client the broker built keeps its reporter
    expect(broker.isReady()).toBe(false);
    expect(clock.timerCount()).toBe(0);

    // A later connect works and subscribes.
    current = working;
    state.redisGate = Promise.resolve();
    await broker.connect();
    await broker.subscribe('work', () => {}, { queue: 'wq' });
    expect(broker.isReady()).toBe(true);
    await clock.finish(broker.disconnect());
    expect(clock.timerCount()).toBe(0);
  });

  it('reports the disconnect over the driver error when the client opened late', async () => {
    const clock = clockRuntime();
    const gate = Promise.withResolvers<void>();
    const held = new HeldRedis(gate.promise, { now: clock.runtime.hrtime });
    const working = new FakeRedisStreamsClient({ now: clock.runtime.hrtime });
    let current: FakeRedisStreamsClient = held;
    state.redisGate = Promise.resolve();
    state.makeRedis = (): object => current;

    const broker = new RedisStreamsBroker(clock.runtime, new JsonSerializer(), {
      url: 'redis://held',
    });
    const connecting = broker.connect();
    await flushCloud(); // held.connect() is running, held by the gate
    await clock.finish(broker.disconnect());
    expect(held.disconnect).toHaveBeenCalledOnce(); // the stop ends the half-open client
    gate.reject(new Error('Connection is closed.'));
    await expect(connecting).rejects.toThrow(
      'RedisStreamsBroker was disconnected while it was connecting',
    );
    expect(held.disconnect).toHaveBeenCalledTimes(2); // then it is force-closed
    expect(held.events.listenerCount('error')).toBe(0);
    expect(broker.isReady()).toBe(false);
    expect(clock.timerCount()).toBe(0);

    // A later connect works and subscribes.
    current = working;
    await broker.connect();
    await broker.subscribe('work', () => {}, { queue: 'wq' });
    expect(broker.isReady()).toBe(true);
    await clock.finish(broker.disconnect());
    expect(clock.timerCount()).toBe(0);
  });

  it('closes a client that opens after the disconnect', async () => {
    const clock = clockRuntime();
    const gate = Promise.withResolvers<void>();
    const held = new HeldRedis(gate.promise, { now: clock.runtime.hrtime });
    state.redisGate = Promise.resolve();
    state.makeRedis = (): object => held;

    const broker = new RedisStreamsBroker(clock.runtime, new JsonSerializer(), {
      url: 'redis://held',
    });
    const connecting = broker.connect();
    await flushCloud();
    await clock.finish(broker.disconnect());
    gate.resolve();
    await expect(connecting).rejects.toThrow(
      'RedisStreamsBroker was disconnected while it was connecting',
    );
    expect(held.disconnect).toHaveBeenCalledTimes(2);
    expect(broker.isReady()).toBe(false);
    expect(clock.timerCount()).toBe(0); // no poll or reclaim timer was started
  });

  it('leaves the fields of a later connect alone when the overtaken one ends late', async () => {
    const clock = clockRuntime();
    const gate = Promise.withResolvers<void>();
    const held = new HeldRedis(gate.promise, { now: clock.runtime.hrtime });
    const working = new FakeRedisStreamsClient({ now: clock.runtime.hrtime });
    let built = 0;
    state.redisGate = Promise.resolve();
    state.makeRedis = (): object => (built++ === 0 ? held : working);

    const broker = new RedisStreamsBroker(clock.runtime, new JsonSerializer(), {
      url: 'redis://held',
    });
    const first = broker.connect();
    first.catch(() => {});
    await flushCloud(); // held.connect() is held by the gate
    await clock.finish(broker.disconnect());
    expect(held.disconnect).toHaveBeenCalledOnce();
    await broker.connect(); // a later connect owns the fields now
    expect(broker.isReady()).toBe(true);
    gate.reject(new Error('Connection is closed.'));
    await expect(first).rejects.toThrow(
      'RedisStreamsBroker was disconnected while it was connecting',
    );
    expect(held.disconnect).toHaveBeenCalledTimes(2); // the later client was not touched
    expect(working.connectCalled).toBe(true);
    await broker.subscribe('work', () => {}, { queue: 'wq' });
    await clock.finish(broker.disconnect());
    expect(clock.timerCount()).toBe(0);
  });
});

describe('NatsBroker, disconnected while it connects', () => {
  it.each(['answers', 'refuses'] as const)(
    'closes the attempt when the disconnect lands while JetStream was being established (%s)',
    async (mode) => {
      const clock = clockRuntime();
      const server = new FakeJetStream(clock.runtime, { subjects: ['>'] });
      const base = server.client;
      const gate = Promise.withResolvers<void>();
      const closes = vi.fn(() => base.close());
      let held = true;
      const client: INatsConnection = {
        ...base,
        // Only the first attempt is held.
        jetstreamManager: () => {
          const first = held;
          held = false;
          return first ? gate.promise.then(() => base.jetstreamManager()) : base.jetstreamManager();
        },
        close: () => closes(),
      };
      const broker = new NatsBroker(clock.runtime, new JsonSerializer(), {
        client,
        headersFactory: () => new FakeHeaders(),
      });
      const connecting = broker.connect();
      await flushCloud(); // the JetStream check is held by the gate
      const closing = clock.finish(broker.disconnect());
      if (mode === 'answers') gate.resolve();
      else gate.reject(new Error('CONNECTION_CLOSED'));
      await expect(connecting).rejects.toThrow(
        'NatsBroker was disconnected while it was connecting',
      );
      await closing;
      expect(broker.isReady()).toBe(false);
      expect(closes).toHaveBeenCalled();
      expect(clock.timerCount()).toBe(0);

      // A later connect works and subscribes.
      await broker.connect();
      await broker.subscribe('work', () => {}, { queue: 'workers' });
      expect(broker.isReady()).toBe(true);
      await clock.finish(broker.disconnect());
      expect(clock.timerCount()).toBe(0);
      server.dispose();
    },
  );
});

describe('NatsBroker, disconnected while its client connects', () => {
  it('closes the late connection and leaves a later one alone', async () => {
    const clock = clockRuntime();
    const late = new FakeJetStream(clock.runtime, { subjects: ['>'] });
    const later = new FakeJetStream(clock.runtime, { subjects: ['>'] });
    const gate = Promise.withResolvers<object>();
    const attempts = [gate.promise, Promise.resolve(later.client)];
    state.connectNats = () => attempts.shift()!;

    const broker = new NatsBroker(clock.runtime, new JsonSerializer(), { url: 'nats://held' });
    const connecting = broker.connect();
    connecting.catch(() => {});
    await flushCloud();
    await clock.finish(broker.disconnect());
    await broker.connect();
    gate.resolve(late.client);
    await expect(connecting).rejects.toThrow('NatsBroker was disconnected while it was connecting');
    expect(late.closed).toBe(true);
    expect(later.closed).toBe(false);
    await broker.subscribe('work', () => {}, { queue: 'workers' });
    expect(later.consumers.size).toBe(1);
    await clock.finish(broker.disconnect());
    expect(clock.timerCount()).toBe(0);
    late.dispose();
    later.dispose();
  });
});

describe('GcpPubSubBroker, disconnected while it connects', () => {
  it('builds no transport when the disconnect lands while the module loaded', async () => {
    const clock = clockRuntime();
    const gate = Promise.withResolvers<void>();
    const built: FakePubSubClient[] = [];
    state.pubsubGate = gate.promise;
    state.makePubSub = (): object => {
      const client = new FakePubSubClient();
      built.push(client);
      return client;
    };

    const broker = new GcpPubSubBroker(clock.runtime, new JsonSerializer(), { projectId: 'held' });
    const connecting = broker.connect();
    await flushCloud(); // the module load is held by the gate
    const closing = clock.finish(broker.disconnect());
    gate.resolve();
    await expect(connecting).rejects.toThrow(
      'GcpPubSubBroker was disconnected while it was connecting',
    );
    await closing;
    expect(built).toEqual([]); // the transport was never built
    expect(broker.isReady()).toBe(false);
    expect(clock.timerCount()).toBe(0);

    // A later connect works and subscribes.
    state.pubsubGate = Promise.resolve();
    await broker.connect();
    await broker.subscribe('work', () => {}, { queue: 'sub' });
    expect(built).toHaveLength(1);
    expect(broker.isReady()).toBe(true);
    await clock.finish(broker.disconnect());
    expect(clock.timerCount()).toBe(0);
  });
});

describe('ServiceBusBroker, disconnected while it connects', () => {
  it('builds no transport when the disconnect lands while the module loaded', async () => {
    const clock = clockRuntime();
    const gate = Promise.withResolvers<void>();
    state.serviceBusGate = gate.promise;
    state.serviceBusModule = serviceBusSdk().module;

    const broker = new ServiceBusBroker(clock.runtime, new JsonSerializer(), {
      connectionString: 'Endpoint=sb://held.servicebus.windows.net/;SharedAccessKeyName=k',
    });
    const connecting = broker.connect();
    await flushCloud(); // the module load is held by the gate
    const closing = clock.finish(broker.disconnect());
    gate.resolve();
    await expect(connecting).rejects.toThrow(
      'ServiceBusBroker was disconnected while it was connecting',
    );
    await closing;
    expect(broker.isReady()).toBe(false);
    expect(clock.timerCount()).toBe(0);

    // A later connect works and subscribes.
    state.serviceBusGate = Promise.resolve();
    await broker.connect();
    await broker.subscribe('work', () => {}, { queue: 'sub' });
    expect(broker.isReady()).toBe(true);
    await clock.finish(broker.disconnect());
    expect(clock.timerCount()).toBe(0);
  });
});
