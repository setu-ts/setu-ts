import { httpStatusHintOf } from '@setu-ts/common';
/** A Redis Streams reply inbox that opens while its broker disconnects, and one that begins too late. */
import { describe, expect, it, vi } from 'vitest';
import type { IRuntimeServices } from '@setu-ts/common';
import { RedisStreamsBroker } from '../../src/brokers/redis-streams-broker.ts';
import { ReplyInboxUnavailableError } from '../../src/errors.ts';
import type { IRedisStreamsClient } from '../../src/interfaces/index.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';
import { flushCloud } from '../fixtures/cloud-transports.ts';
import { unhandledDuring } from '../fixtures/rejecting-log.ts';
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

/**
 * A client whose group reads really block: one holds its whole connection
 * until the connection is closed, whichever way it closes, as on a real
 * server. `waiting` counts the reads in flight.
 */
class BlockingReads extends FakeRedisStreamsClient {
  waiting = 0;
  /** What a read whose connection closed answers with. */
  endedWith = 'UNBLOCKED the stream or its group is gone';
  /** Whether the duplicate carries `disconnect()`, as an ioredis one does. */
  readonly forced: boolean;
  constructor(runtime: IRuntimeServices, forced = true) {
    super({ now: runtime.hrtime });
    this.forced = forced;
  }
  override duplicate(): IRedisStreamsClient {
    const ended = new Set<(error: Error) => void>();
    const close = (): void => {
      for (const settle of [...ended]) settle(new Error(this.endedWith));
      ended.clear();
    };
    const facade: Partial<IRedisStreamsClient> & { disconnect?: () => void } = {
      xreadgroup: (...args: string[]) => this.#hold(args, ended),
      connect: () => Promise.resolve(),
      // A read in flight ends when its connection closes, by force or by QUIT.
      quit: () => {
        close();
        return Promise.resolve();
      },
      ...(this.forced ? { disconnect: (): void => close() } : {}),
    };
    return facade as IRedisStreamsClient;
  }
  /** Answers at once with what the stream holds, or blocks until it closes. */
  async #hold(args: string[], ended: Set<(error: Error) => void>): Promise<unknown[][] | null> {
    const found = await super.xreadgroup(...args);
    const at = args.indexOf('BLOCK');
    if (found !== null || at < 0) return found;
    this.waiting++;
    try {
      return await new Promise<null>((_resolve, reject) => {
        ended.add(reject);
      });
    } finally {
      this.waiting--;
    }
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

  it('receives it when the disconnect begins while the reply inbox opens', async () => {
    const clock = clockRuntime();
    const { client, broker, other } = await pair(clock);
    const gate = Promise.withResolvers<void>();
    const outcomes: unknown[] = [];
    await broker.subscribe(
      'orders',
      async () => {
        outcomes.push(await broker.request('price', {}).catch((error: Error) => error.message));
      },
      { queue: 'workers' },
    );
    const describeStream = client.xinfo.bind(client);
    let opening = false;
    vi.spyOn(client, 'xinfo').mockImplementation(async (...args) => {
      if (args.some((arg) => String(arg).startsWith('rr.inbox.'))) {
        opening = true;
        await gate.promise;
      }
      return await describeStream(...args);
    });
    await client.xadd('orders', '*', 'payload', '{}');
    await clock.advance(5);
    expect(opening).toBe(true);

    const disconnected = broker.disconnect();
    gate.resolve();
    await clock.finish(disconnected);

    expect(outcomes).toEqual([7]);
    await clock.finish(other.disconnect());
    expect(clock.timerCount()).toBe(0);
  });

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

  /** A broker whose reply inbox reads really block. */
  async function blockingInbox(
    clock: ReturnType<typeof clockRuntime>,
    blockSizeMs: number,
    forced: boolean,
    error: (message: string) => void,
  ): Promise<{ client: BlockingReads; broker: RedisStreamsBroker }> {
    const client = new BlockingReads(clock.runtime, forced);
    const broker = new RedisStreamsBroker(clock.runtime, new JsonSerializer(), {
      client,
      pollIntervalMs: 5,
      blockSizeMs,
      logger: { error, warn: () => {} },
    });
    await broker.connect();
    return { client, broker };
  }

  it.each([60_000, 0])(
    'removes an open inbox whose read is in flight, without waiting for it (blockSizeMs %i)',
    async (blockSizeMs) => {
      const clock = clockRuntime();
      const error = vi.fn();
      const { client, broker } = await blockingInbox(clock, blockSizeMs, true, error);
      const refused = broker.request('price', {}).catch((reason: Error) => reason.message);
      await clock.advance(50);
      expect(client.waiting).toBe(1); // the read holds its connection
      const started = clock.runtime.hrtime();
      await clock.finish(broker.disconnect());
      // The stop did not wait out the read's block time.
      expect(clock.runtime.hrtime() - started).toBeLessThan(5_000);
      await refused;
      expect(client.waiting).toBe(0);
      expect(
        client.calls
          .filter(({ method, args }) => method === 'call' && args[0] === 'DEL')
          .map(({ args }) => args[1]),
      ).toEqual([expect.stringMatching(/^rr\.inbox\./u)]);
      expect(error).not.toHaveBeenCalled();
      expect(clock.timerCount()).toBe(0);
    },
  );

  it('removes an open inbox when the duplicate can only be quit', async () => {
    const clock = clockRuntime();
    const error = vi.fn();
    const { client, broker } = await blockingInbox(clock, 60_000, false, error);
    const refused = broker.request('price', {}).catch((reason: Error) => reason.message);
    await clock.advance(50);
    expect(client.waiting).toBe(1);
    const started = clock.runtime.hrtime();
    await clock.finish(broker.disconnect());
    expect(clock.runtime.hrtime() - started).toBeLessThan(5_000);
    await refused;
    expect(client.waiting).toBe(0);
    expect(client.calls.some(({ method, args }) => method === 'call' && args[0] === 'DEL')).toBe(
      true,
    );
    expect(error).not.toHaveBeenCalled();
    expect(clock.timerCount()).toBe(0);
  });

  it.each(['NOGROUP', 'UNBLOCKED'] as const)(
    'creates nothing again for a read that ends with %s after the delete',
    async (code) => {
      const clock = clockRuntime();
      const error = vi.fn();
      const { client, broker } = await blockingInbox(clock, 60_000, true, error);
      const refused = broker.request('price', {}).catch((reason: Error) => reason.message);
      await clock.advance(50);
      expect(client.waiting).toBe(1);
      client.endedWith = `${code} the stream or its group is gone`;
      await clock.finish(broker.disconnect());
      await refused;
      const deletedAt = client.calls.findIndex(
        ({ method, args }) => method === 'call' && args[0] === 'DEL',
      );
      expect(deletedAt).toBeGreaterThan(-1);
      expect(
        client.calls
          .slice(deletedAt)
          .some(({ method, args }) => method === 'xgroup' && args[0] === 'CREATE'),
      ).toBe(false);
      expect(error).not.toHaveBeenCalled();
    },
  );

  it('still waits for a running delivery of an application subscription before the clean-up', async () => {
    const clock = clockRuntime();
    const client = new FakeRedisStreamsClient({ now: clock.runtime.hrtime });
    const broker = new RedisStreamsBroker(clock.runtime, new JsonSerializer(), {
      client,
      pollIntervalMs: 5,
    });
    await broker.connect();
    const gate = Promise.withResolvers<void>();
    let settled = false;
    await broker.subscribe(
      'orders',
      async () => {
        await gate.promise;
        settled = true;
      },
      { queue: 'workers' },
    );
    await client.xadd('orders', '*', 'payload', '{}');
    await clock.advance(5);
    expect(settled).toBe(false);
    const stopped = broker.disconnect();
    await flushCloud();
    // The delivery is awaited first: nothing of the subscription is removed yet.
    expect(
      client.calls.some(({ method, args }) => method === 'xgroup' && args[0] === 'DELCONSUMER'),
    ).toBe(false);
    gate.resolve();
    await clock.finish(stopped);
    expect(settled).toBe(true);
    // The delivery was settled, and the clean-up came after it.
    const ackAt = client.calls.findIndex(({ method }) => method === 'xack');
    const cleanAt = client.calls.findIndex(
      ({ method, args }) => method === 'xgroup' && args[0] === 'DELCONSUMER',
    );
    expect(ackAt).toBeGreaterThan(-1);
    expect(cleanAt).toBeGreaterThan(ackAt);
    expect(clock.timerCount()).toBe(0);
  });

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
    expect(clock.runtime.hrtime() - started).toBeLessThanOrEqual(2_100);
    expect(await refused).toBe('Broker disconnected before a reply was received');
    expect(clock.timerCount()).toBe(0);
  });
});

describe('a reply inbox whose expiry the server refuses', () => {
  /** A connected broker with a responder, whose `call` the test can refuse. */
  async function refusedExpiry(clock: ReturnType<typeof clockRuntime>): Promise<{
    client: FakeRedisStreamsClient;
    broker: RedisStreamsBroker;
    call: (...args: Parameters<FakeRedisStreamsClient['call']>) => Promise<unknown>;
  }> {
    const client = new FakeRedisStreamsClient({ now: clock.runtime.hrtime });
    const broker = new RedisStreamsBroker(clock.runtime, new JsonSerializer(), {
      client,
      pollIntervalMs: 5,
    });
    await broker.connect();
    await broker.respond('price', () => 7);
    return { client, broker, call: client.call.bind(client) };
  }

  /** The inbox address the opening asked an expiry for. */
  function inboxOf(client: FakeRedisStreamsClient): string {
    return client.calls.find(({ method, args }) => method === 'call' && args[0] === 'EXPIRE')!
      .args[1] as string;
  }

  it('refuses the request with the cause, removes the stream, and opens a fresh one next time', async () => {
    const clock = clockRuntime();
    const { client, broker, call } = await refusedExpiry(clock);
    const refusal = new Error('NOPERM the expiry command is not allowed');
    // The spy answers the expiry itself, so the address comes from its calls.
    const refusedCall = vi
      .spyOn(client, 'call')
      .mockImplementation((...args: Parameters<typeof call>) =>
        args[0] === 'EXPIRE' ? Promise.reject(refusal) : call(...args),
      );
    const error = await broker.request('price', {}).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ReplyInboxUnavailableError);
    expect(httpStatusHintOf(error)?.status).toBe(503);
    const inbox = refusedCall.mock.calls.find(([command]) => command === 'EXPIRE')![1] as string;
    expect((error as Error).message).toBe(
      `Cannot open the reply inbox "${inbox}": Redis refused EXPIRE, and an inbox without an expiry would stay for ever; allow EXPIRE and DEL for this user`,
    );
    expect((error as { cause?: unknown }).cause).toBe(refusal);
    // The stream went away with the failed opening.
    expect(
      client.calls.some(
        ({ method, args }) => method === 'call' && args[0] === 'DEL' && args[1] === inbox,
      ),
    ).toBe(true);
    expect(client.entries(inbox)).toEqual([]);
    // The next request opens a fresh inbox and works.
    refusedCall.mockRestore();
    await expect(clock.finish(broker.request('price', {}))).resolves.toBe(7);
    const fresh = client.calls
      .filter(({ method, args }) => method === 'call' && args[0] === 'EXPIRE')
      .map(({ args }) => args[1]);
    expect(fresh).toHaveLength(1);
    expect(fresh[0]).not.toBe(inbox);
    await clock.finish(broker.disconnect());
    expect(clock.timerCount()).toBe(0);
  });

  it('still refuses with its own error when the removal is refused too, and leaves nothing unhandled', async () => {
    const clock = clockRuntime();
    const { client, broker, call } = await refusedExpiry(clock);
    // Not a spy: vitest observes what a spy returns, which hides an unhandled one.
    client.call = (...args: Parameters<typeof call>) =>
      args[0] === 'EXPIRE' || args[0] === 'DEL'
        ? Promise.reject(new Error('NOPERM the command is not allowed'))
        : call(...args);
    const unhandled = await unhandledDuring(async () => {
      await expect(broker.request('price', {})).rejects.toThrow(ReplyInboxUnavailableError);
    });
    expect(unhandled).toEqual([]);
    await clock.finish(broker.disconnect());
  });

  it('rethrows the connection error of a lost expiry, and still tries the removal', async () => {
    const clock = clockRuntime();
    const { client, broker, call } = await refusedExpiry(clock);
    const lost = new Error('Connection timeout');
    // The spy answers the expiry itself, so the address comes from its calls.
    const lostCall = vi
      .spyOn(client, 'call')
      .mockImplementation((...args: Parameters<typeof call>) =>
        args[0] === 'EXPIRE' ? Promise.reject(lost) : call(...args),
      );
    const error = await broker.request('price', {}).catch((reason: unknown) => reason);
    expect(error).toBe(lost);
    const inbox = lostCall.mock.calls.find(([command]) => command === 'EXPIRE')![1] as string;
    expect(
      client.calls.some(
        ({ method, args }) => method === 'call' && args[0] === 'DEL' && args[1] === inbox,
      ),
    ).toBe(true);
    await clock.finish(broker.disconnect());
  });

  it('reports the refused create when the expiry is refused too, and leaves nothing unhandled', async () => {
    const clock = clockRuntime();
    const { client, broker, call } = await refusedExpiry(clock);
    vi.spyOn(client, 'xgroup').mockRejectedValue(
      new Error('NOPERM the group command is not allowed'),
    );
    // Not a spy: vitest observes what a spy returns, which hides an unhandled one.
    client.call = (...args: Parameters<typeof call>) =>
      args[0] === 'EXPIRE'
        ? Promise.reject(new Error('NOPERM the expiry command is not allowed'))
        : call(...args);
    const unhandled = await unhandledDuring(async () => {
      await expect(broker.request('price', {})).rejects.toThrow(
        'NOPERM the group command is not allowed',
      );
    });
    expect(unhandled).toEqual([]);
    // Nothing was opened for the request.
    expect(client.calls.some(({ method }) => method === 'xreadgroup')).toBe(false);
    await clock.finish(broker.disconnect());
  });

  it('observes an expiry that is refused before the group is answered', async () => {
    const clock = clockRuntime();
    const { client, broker, call } = await refusedExpiry(clock);
    const created = Promise.withResolvers<void>();
    const create = client.xgroup.bind(client);
    vi.spyOn(client, 'xgroup').mockImplementation(async (...args) => {
      if (args[0] === 'CREATE') await created.promise;
      return await create(...args);
    });
    // Not a spy: vitest observes what a spy returns, which hides an unhandled one.
    client.call = (...args: Parameters<typeof call>) =>
      args[0] === 'EXPIRE'
        ? Promise.reject(new Error('NOPERM the expiry command is not allowed'))
        : call(...args);
    const request = broker.request('price', {}).catch((reason: unknown) => reason);
    expect(await unhandledDuring(flushCloud)).toEqual([]);
    created.resolve();
    expect(await request).toBeInstanceOf(ReplyInboxUnavailableError);
    await clock.finish(broker.disconnect());
  });

  it('removes the stream of an opening the stop crossed after the group was made', async () => {
    const clock = clockRuntime();
    const client = new FakeRedisStreamsClient({ now: clock.runtime.hrtime });
    const broker = new RedisStreamsBroker(clock.runtime, new JsonSerializer(), {
      client,
      pollIntervalMs: 5,
    });
    await broker.connect();
    const gate = Promise.withResolvers<void>();
    const create = client.xgroup.bind(client);
    vi.spyOn(client, 'xgroup').mockImplementation(async (...args) => {
      if (args[0] === 'CREATE') await gate.promise;
      return await create(...args);
    });
    const refused = broker.request('price', {}).catch((reason: Error) => reason.message);
    await flushCloud(); // the opening is held at its create
    const stopped = broker.disconnect();
    gate.resolve();
    const unhandled = await unhandledDuring(async () => {
      await clock.finish(stopped);
      expect(await refused).toBe('Broker disconnected before a reply was received');
    });
    expect(unhandled).toEqual([]);
    const inbox = inboxOf(client);
    expect(
      client.calls.some(
        ({ method, args }) => method === 'call' && args[0] === 'DEL' && args[1] === inbox,
      ),
    ).toBe(true);
    expect(clock.timerCount()).toBe(0);
  });

  it('keeps the stream of an application subscription the stop crossed after its group was made', async () => {
    const clock = clockRuntime();
    const client = new FakeRedisStreamsClient({ now: clock.runtime.hrtime });
    const broker = new RedisStreamsBroker(clock.runtime, new JsonSerializer(), {
      client,
      pollIntervalMs: 5,
    });
    await broker.connect();
    await client.xadd('orders', '*', 'payload', '{"id":1}');
    const create = client.xgroup.bind(client);
    let stopped: Promise<void> | undefined;
    vi.spyOn(client, 'xgroup').mockImplementation(async (...args) => {
      const made = await create(...args);
      stopped ??= broker.disconnect();
      return made;
    });
    const subscribed = await broker
      .subscribe('orders', () => {}, { queue: 'workers' })
      .then(
        () => 'subscribed',
        () => 'refused',
      );
    await clock.finish(stopped!);
    expect(subscribed).toBe('refused');
    expect(client.entries('orders')).toHaveLength(1);
    expect(client.calls.some(({ method, args }) => method === 'call' && args[0] === 'DEL')).toBe(
      false,
    );
  });

  it('keeps a stream whose group was there before the refused opening', async () => {
    const clock = clockRuntime();
    const { client, broker, call } = await refusedExpiry(clock);
    vi.spyOn(client, 'xgroup').mockRejectedValue(
      new Error('BUSYGROUP Consumer Group name already exists'),
    );
    const removed: unknown[] = [];
    client.call = (...args: Parameters<typeof call>) => {
      if (args[0] === 'DEL') removed.push(args[1]);
      return args[0] === 'EXPIRE'
        ? Promise.reject(new Error('NOPERM the expiry command is not allowed'))
        : call(...args);
    };
    await expect(broker.request('price', {})).rejects.toThrow(ReplyInboxUnavailableError);
    expect(removed).toEqual([]);
    await clock.finish(broker.disconnect());
  });

  it('the error without a reason keeps its message byte for byte', () => {
    expect(new ReplyInboxUnavailableError('messaging.replies').message).toBe(
      'Cannot create reply subscription on topic "messaging.replies" — ' +
        'the reply topic must pre-exist and the identity needs the Manage right',
    );
  });
});
