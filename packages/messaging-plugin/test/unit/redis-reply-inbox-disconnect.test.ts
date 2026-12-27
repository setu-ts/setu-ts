/** A Redis Streams reply inbox that opens while its broker disconnects, and one that begins too late. */
import { describe, expect, it, vi } from 'vitest';
import { RedisStreamsBroker } from '../../src/brokers/redis-streams-broker.ts';
import { RequestReplyCore } from '../../src/brokers/request-reply-core.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';
import { flushCloud } from '../fixtures/cloud-transports.ts';
import { FakeRedisStreamsClient, ownedByReceiver } from '../fixtures/fake-ioredis-client.ts';

/** Two brokers over one stream client, with a responder on `price`. */
async function pair(clock: ReturnType<typeof clockRuntime>): Promise<{
  client: FakeRedisStreamsClient;
  broker: RedisStreamsBroker;
  other: RedisStreamsBroker;
}> {
  const client = new FakeRedisStreamsClient({ now: clock.runtime.hrtime });
  const start = async (): Promise<RedisStreamsBroker> => {
    const broker = new RedisStreamsBroker(clock.runtime, new JsonSerializer(), {
      client,
      pollIntervalMs: 5,
    });
    await broker.connect();
    return broker;
  };
  const [broker, other] = [await start(), await start()];
  await other.respond('price', () => 7);
  return { client, broker, other };
}

/** A client whose `QUIT` the test holds back, so a stop stays between its steps. */
class HeldQuit extends FakeRedisStreamsClient {
  readonly gate: Promise<void>;
  constructor(gate: Promise<void>, now: () => number) {
    super({ now });
    this.gate = gate;
  }
  override async quit(): Promise<void> {
    await this.gate;
    await super.quit();
  }
}

describe('a Redis Streams handler that waits for a reply while the broker disconnects', () => {
  it.each(['before', 'after'] as const)(
    'receives it when the reply inbox opened %s the disconnect began',
    async (opened) => {
      const clock = clockRuntime();
      const { client, broker, other } = await pair(clock);
      if (opened === 'before') {
        await expect(clock.finish(broker.request('price', {}))).resolves.toBe(7);
      }
      const gate = Promise.withResolvers<void>();
      const outcomes: unknown[] = [];
      await broker.subscribe(
        'orders',
        async () => {
          await gate.promise;
          outcomes.push(await broker.request('price', {}).catch((error: Error) => error.message));
        },
        { queue: 'workers' },
      );
      await client.xadd('orders', '*', 'payload', '{}');
      await clock.advance(5);

      const disconnected = broker.disconnect();
      gate.resolve();
      await clock.finish(disconnected);

      expect(outcomes).toEqual([7]);
      // The inbox stream went with the broker.
      expect(
        client.calls.filter(
          ({ method, args }) =>
            method === 'call' && args[0] === 'DEL' && String(args[1]).startsWith('rr.inbox.'),
        ).length,
      ).toBeGreaterThan(0);
      await clock.finish(other.disconnect());
      expect(clock.timerCount()).toBe(0);
    },
  );

  it('refuses a request that begins after the inbox closed, and opens nothing for it', async () => {
    const clock = clockRuntime();
    const gate = Promise.withResolvers<void>();
    const client = ownedByReceiver(new HeldQuit(gate.promise, clock.runtime.hrtime));
    const broker = new RedisStreamsBroker(clock.runtime, new JsonSerializer(), {
      client,
      pollIntervalMs: 5,
    });
    await broker.connect();
    const before = client.calls.length;
    const stopped = broker.disconnect();
    await flushCloud(); // the stop waits behind the client's QUIT
    await expect(broker.request('price', {})).rejects.toThrow(
      'RedisStreamsBroker disconnected while subscribing',
    );
    expect(client.calls.length).toBe(before); // nothing was opened for the request
    gate.resolve();
    await clock.finish(stopped);
    expect(clock.timerCount()).toBe(0);
  });

  it.each(['xinfo', 'xgroup', 'call'] as const)(
    'refuses an inbox whose opening crosses the close at %s, and opens no reader',
    async (step) => {
      const clock = clockRuntime();
      const client = new FakeRedisStreamsClient({ now: clock.runtime.hrtime });
      const broker = new RedisStreamsBroker(clock.runtime, new JsonSerializer(), {
        client,
        pollIntervalMs: 5,
      });
      await broker.connect();
      const gate = Promise.withResolvers<void>();
      const methods = client as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      // The step exists on the fake; the broker reaches it through the instance.
      const original = methods[step]!.bind(client);
      vi.spyOn(methods, step).mockImplementationOnce(async (...args: unknown[]) => {
        await gate.promise;
        return await original(...args);
      });
      const refused = broker.request('price', {});
      await flushCloud(); // the opening is held at its step
      const stopped = broker.disconnect(); // waits behind the held open
      gate.resolve();
      await expect(refused).rejects.toThrow('Broker disconnected before a reply was received');
      await clock.finish(stopped);
      expect(clock.timerCount()).toBe(0);
      expect(
        client.calls.filter(({ method }) => method === 'xreadgroup' || method === 'xread'),
      ).toEqual([]);
      // A stream that was made goes away on its own.
      const made = client.calls.some(({ method }) => method === 'xgroup');
      const expires = client.calls.filter(
        ({ method, args }) => method === 'call' && args[0] === 'EXPIRE',
      );
      expect(expires).toHaveLength(made ? 1 : 0);
    },
  );

  it('makes an inbox expire although Redis does not answer until after the stop', async () => {
    const clock = clockRuntime();
    const client = new FakeRedisStreamsClient({ now: clock.runtime.hrtime });
    const broker = new RedisStreamsBroker(clock.runtime, new JsonSerializer(), {
      client,
      pollIntervalMs: 5,
    });
    await broker.connect();
    const group = vi.spyOn(client, 'xgroup').mockReturnValue(new Promise(() => {}));
    const refused = broker.request('price', {}).catch((error: Error) => error.message);
    await flushCloud();
    await clock.finish(broker.disconnect());
    expect(group).toHaveBeenCalledOnce();
    expect(
      client.calls.filter(({ method, args }) => method === 'call' && args[0] === 'EXPIRE'),
    ).toHaveLength(1);
    await refused;
  });

  it.each([
    [2_000, 3_000],
    [0, 6_000],
  ])(
    'waits for the blocking read of an open inbox (blockSizeMs %i)',
    async (blockSizeMs, bound) => {
      const clock = clockRuntime();
      const broker = new RedisStreamsBroker(clock.runtime, new JsonSerializer(), {
        client: new FakeRedisStreamsClient({ now: clock.runtime.hrtime }),
        pollIntervalMs: 5,
        blockSizeMs,
      });
      await broker.connect();
      const close = vi.spyOn(RequestReplyCore.prototype, 'close');
      await clock.finish(broker.disconnect());
      expect(close).toHaveBeenCalledWith({ retireBoundMs: bound });
      close.mockRestore();
    },
  );

  it('ends the stop when Redis never answers an inbox that is opening', async () => {
    const clock = clockRuntime();
    const client = new FakeRedisStreamsClient({ now: clock.runtime.hrtime });
    const broker = new RedisStreamsBroker(clock.runtime, new JsonSerializer(), {
      client,
      pollIntervalMs: 5,
    });
    await broker.connect();
    vi.spyOn(client as { xinfo(): Promise<unknown> }, 'xinfo').mockReturnValue(
      new Promise(() => {}),
    );
    const refused = broker.request('price', {}).catch((error: Error) => error.message);
    await flushCloud();
    const started = clock.runtime.hrtime();
    await clock.finish(broker.disconnect());
    expect(clock.runtime.hrtime() - started).toBeLessThanOrEqual(1_100);
    expect(await refused).toBe('Broker disconnected before a reply was received');
    expect(clock.timerCount()).toBe(0);
  });
});
