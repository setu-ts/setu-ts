/**
 * The connection a Redis Streams subscription reads on: its own duplicate of
 * the broker's client, replaced when it dies and closed with the subscription.
 *
 * @module
 */
import { describe, expect, it, vi } from 'vitest';
import type { IRedisStreamsClient } from '../../src/interfaces/index.ts';
import type { BrokerLogger } from '../../src/brokers/broker-logger.ts';
import { RedisStreamsBroker } from '../../src/brokers/redis-streams-broker.ts';
import { JsonSerializer } from '../../src/serializers/json-serializer.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';
import { FakeRedisStreamsClient } from '../fixtures/fake-ioredis-client.ts';

type Answer = unknown[][] | null;

/** One duplicate, whose reads the test answers. */
class ReaderConnection {
  readonly reads: { args: string[]; answer: PromiseWithResolvers<Answer> }[] = [];
  readonly closed: ('quit' | 'disconnect')[] = [];
  errorListeners = 0;
  connect = vi.fn(() => Promise.resolve());
  quit = vi.fn((): Promise<void> => {
    this.closed.push('quit');
    return Promise.resolve();
  });
  disconnect(): void {
    this.closed.push('disconnect');
    for (const read of this.reads) read.answer.reject(new Error('Connection is closed.'));
  }
  on(event: string): void {
    if (event === 'error') this.errorListeners++;
  }
  #read = (...args: string[]): Promise<Answer> => {
    const answer = Promise.withResolvers<Answer>();
    // A rejection nobody waits for any more is the reader's to absorb.
    answer.promise.catch(() => {});
    this.reads.push({ args, answer });
    return answer.promise;
  };
  xreadgroup = this.#read;
  xread = this.#read;
}

/** The broker's client: everything but reading goes to the stateful fake. */
class MainClient extends FakeRedisStreamsClient {
  readonly readers: ReaderConnection[] = [];
  readonly overrides: unknown[] = [];
  prepare: (reader: ReaderConnection) => void = () => {};
  ping(): Promise<string> {
    return Promise.resolve('PONG');
  }
  override duplicate(override?: unknown): IRedisStreamsClient {
    const reader = new ReaderConnection();
    this.prepare(reader);
    this.readers.push(reader);
    this.overrides.push(override);
    return reader as unknown as IRedisStreamsClient;
  }
}

const reset = (): Error => Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
const entry = (id: string, payload = '1'): Answer => [['t', [[id, ['payload', payload]]]]];

async function connected(
  options: { blockSizeMs?: number; logger?: BrokerLogger; client?: IRedisStreamsClient } = {},
) {
  const clock = clockRuntime();
  const main = new MainClient();
  const logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
  const broker = new RedisStreamsBroker(clock.runtime, new JsonSerializer(), {
    client: main,
    logger,
    ...options,
  });
  await broker.connect();
  return { clock, main, broker, logger };
}

/** The four ways to subscribe, each of which must read on its own connection. */
const SUBSCRIBE: Record<string, (broker: RedisStreamsBroker, queue: string) => Promise<unknown>> = {
  'one message at a time': (b, queue) => b.subscribe('t', () => {}, { queue }),
  'in batches': (b, queue) => b.subscribeBatch('t', () => {}, { queue, maxSize: 3 }),
  'fan-out': (b) => b.subscribe('t', () => {}, { fanOut: true }),
  'fan-out in batches': (b) => b.subscribeBatch('t', () => {}, { fanOut: true }),
};

describe('a Redis Streams subscription reads on its own connection', () => {
  it.each(Object.keys(SUBSCRIBE))('%s', async (kind) => {
    const { clock, main, broker } = await connected();
    const mainRead = vi.spyOn(main, 'xreadgroup');
    const mainPlainRead = vi.spyOn(main, 'xread');

    await SUBSCRIBE[kind]!(broker, 'a');
    await SUBSCRIBE[kind]!(broker, 'b');
    await clock.advance(100);

    expect(main.readers).toHaveLength(2);
    expect(main.overrides).toEqual([{ lazyConnect: true }, { lazyConnect: true }]);
    for (const reader of main.readers) {
      expect(reader.connect).toHaveBeenCalledOnce();
      expect(reader.errorListeners).toBe(1);
      expect(reader.reads).toHaveLength(1);
      expect(reader.reads[0]!.args).toContain('BLOCK');
      reader.reads[0]!.answer.resolve(null);
    }
    expect(mainRead).not.toHaveBeenCalled();
    expect(mainPlainRead).not.toHaveBeenCalled();
    await broker.disconnect();
  });

  it('gives the reply inbox a connection too', async () => {
    const { clock, main, broker } = await connected();

    const reply = broker.request('rpc', 1, { timeoutMs: 50 });
    reply.catch(() => {});
    await clock.advance(0);
    for (let n = 0; n < 50; n++) await Promise.resolve();

    expect(main.readers).toHaveLength(1);
    await clock.advance(60);
    await expect(reply).rejects.toThrow();
    const closing = broker.disconnect();
    await clock.advance(5000);
    await closing;
  });
});

describe('the reading loop', () => {
  it('reads again at once after a message and after a full wait', async () => {
    const { clock, main, broker } = await connected({ blockSizeMs: 1000 });
    const seen: unknown[] = [];
    await broker.subscribe('t', (message) => void seen.push(message));
    await clock.advance(100);
    const [reader] = main.readers;

    reader!.reads[0]!.answer.resolve(entry('1-0'));
    for (let n = 0; n < 50; n++) await Promise.resolve();
    expect(seen).toEqual([1]);
    expect(reader!.reads).toHaveLength(2);

    await clock.advance(1000);
    const before = reader!.reads.length;
    reader!.reads.at(-1)!.answer.resolve(null);
    for (let n = 0; n < 50; n++) await Promise.resolve();
    expect(reader!.reads).toHaveLength(before + 1);

    reader!.reads.at(-1)!.answer.resolve(null);
    const closing = broker.disconnect();
    await clock.advance(1);
    await closing;
  });

  it('waits for the next tick when an empty answer came back early', async () => {
    const { clock, main, broker } = await connected();
    main.prepare = (reader) => {
      const read = reader.xreadgroup;
      reader.xreadgroup = (...args) => {
        void read(...args);
        return Promise.resolve(null);
      };
    };
    await broker.subscribe('t', () => {});

    await clock.advance(300);

    expect(main.readers[0]!.reads).toHaveLength(3);
    await broker.disconnect();
  });

  it.each([
    [0, '5000'],
    [250, '250'],
  ])('sends blockSizeMs %d as BLOCK %s', async (blockSizeMs, sent) => {
    const { clock, main, broker } = await connected({ blockSizeMs });
    await broker.subscribe('t', () => {});
    await clock.advance(100);

    const { args, answer } = main.readers[0]!.reads[0]!;
    expect(args[args.indexOf('BLOCK') + 1]).toBe(sent);
    answer.resolve(null);
    await broker.disconnect();
  });
});

describe('a client without duplicate()', () => {
  it.each(['warn', 'error'] as const)(
    'checks once per tick, and says so once in %s',
    async (to) => {
      const main = new FakeRedisStreamsClient();
      Object.defineProperty(main, 'duplicate', { value: undefined });
      const error = vi.fn();
      const warn = vi.fn();
      const { clock, broker } = await connected({
        client: main,
        logger: to === 'warn' ? { error, warn } : { error },
      });

      await broker.subscribe('t', () => {});
      await broker.subscribe('u', () => {}, { fanOut: true });
      await clock.advance(300);

      const reads = main.calls.filter((call) => call.method.startsWith('xread'));
      expect(reads).toHaveLength(6);
      for (const read of reads) expect(read.args).not.toContain('BLOCK');
      expect(to === 'warn' ? warn : error).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('has no duplicate()'),
      );
      await broker.disconnect();
    },
  );
});

describe('a client without duplicate() whose logger throws', () => {
  it.each(Object.keys(SUBSCRIBE))('still subscribes: %s', async (kind) => {
    for (const logger of [{ warn: true }, {}]) {
      const main = new FakeRedisStreamsClient();
      Object.defineProperty(main, 'duplicate', { value: undefined });
      const fail = vi.fn(() => {
        throw new Error('log sink is down');
      });
      const { broker } = await connected({
        client: main,
        logger: 'warn' in logger ? { error: () => {}, warn: fail } : { error: fail },
      });

      await SUBSCRIBE[kind]!(broker, 'a');

      expect(fail).toHaveBeenCalledOnce();
      await broker.disconnect();
    }
  });
});

describe('a duplicate that does not answer QUIT', () => {
  it('is disconnected once, after a second', async () => {
    const { clock, main, broker } = await connected();
    main.prepare = (reader) => {
      reader.quit.mockImplementation(() => {
        reader.closed.push('quit');
        return new Promise<void>(() => {});
      });
    };
    await broker.subscribe('t', () => {});
    await clock.advance(100);
    const closing = broker.disconnect();
    main.readers[0]!.reads[0]!.answer.resolve(null);
    await clock.advance(1);
    expect(main.readers[0]!.closed).toEqual(['quit']);
    await clock.advance(1000);
    await closing;
    expect(main.readers[0]!.closed).toEqual(['quit', 'disconnect']);
  });
});

describe('a duplicate that has no disconnect()', () => {
  const quitOnly = (quit?: () => Promise<void>) => (reader: ReaderConnection) => {
    Object.defineProperty(reader, 'disconnect', { value: undefined });
    if (quit !== undefined) reader.quit.mockImplementation(quit);
  };

  it.each([
    ['answers', undefined],
    ['rejects', () => Promise.reject(new Error('EPIPE'))],
    [
      'throws',
      () => {
        throw new Error('closed');
      },
    ],
    ['never answers', () => new Promise<void>(() => {})],
  ])('is asked to quit when it is given up, and QUIT %s', async (_name, quit) => {
    const { clock, main, broker } = await connected();
    main.prepare = quitOnly(quit);
    await broker.subscribe('t', () => {});
    await clock.advance(100);
    main.readers[0]!.reads[0]!.answer.reject(reset());
    await clock.advance(1);

    expect(main.readers[0]!.quit).toHaveBeenCalledOnce();

    await clock.advance(200);
    expect(main.readers).toHaveLength(2);
    main.readers[1]!.reads[0]!.answer.resolve(null);
    const closing = broker.disconnect();
    // The first step lets the close set its timers; the second passes them.
    await clock.advance(1);
    await clock.advance(5000);
    await closing;
  });

  it('is asked to quit when a read outlives the drain', async () => {
    const { clock, main, broker } = await connected({ blockSizeMs: 60_000 });
    main.prepare = quitOnly();
    const subscription = await broker.subscribe('t', () => {});
    await clock.advance(100);

    const closing = subscription.unsubscribe();
    await clock.advance(5000);
    await closing;

    expect(main.readers[0]!.closed).toEqual(['quit']);
    await broker.disconnect();
  });

  it('is not connected only to quit it', async () => {
    const { main, broker } = await connected();
    main.prepare = quitOnly();
    await broker.subscribe('t', () => {});
    await broker.disconnect();
    expect(main.readers[0]!.closed).toEqual([]);
  });
});

describe('a reader whose connection dies', () => {
  it('replaces it, reports the outage once and its end once, and shows it in reachability', async () => {
    const { clock, main, broker, logger } = await connected();
    const seen: unknown[] = [];
    await broker.subscribe('t', (message) => void seen.push(message));
    await clock.advance(100);
    expect(await broker.reachability()).toBe(true);

    for (let failure = 0; failure < 3; failure++) {
      main.readers.at(-1)!.reads.at(-1)!.answer.reject(reset());
      await clock.advance(1);
      expect(await broker.reachability()).toBe(false);
      expect(await broker.isHealthy()).toBe(false);
      expect(main.readers.at(-1)!.closed).toEqual(['disconnect']);
      await clock.advance(2100);
    }

    expect(main.readers).toHaveLength(4);
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('reading "t" failed'),
    );
    main.readers.at(-1)!.reads.at(-1)!.answer.resolve(entry('1-0'));
    await clock.advance(1);
    expect(seen).toEqual([1]);
    expect(await broker.reachability()).toBe(true);
    expect(logger.info).toHaveBeenCalledExactlyOnceWith('Reading "t" works again');
    expect(logger.error).not.toHaveBeenCalled();

    main.readers.at(-1)!.reads.at(-1)!.answer.resolve(null);
    await broker.disconnect();
    expect(clock.timerCount()).toBe(0);
  });

  it('keeps reading, and loses no entry, when the logger throws', async () => {
    const fail = vi.fn(() => {
      throw new Error('log sink is down');
    });
    const { clock, main, broker } = await connected({
      logger: { error: fail, warn: fail, info: fail },
    });
    const seen: unknown[] = [];
    await broker.subscribe('t', (message) => void seen.push(message));
    await clock.advance(100);
    main.readers.at(-1)!.reads.at(-1)!.answer.reject(reset());
    await clock.advance(2100);
    main.readers.at(-1)!.reads.at(-1)!.answer.resolve(entry('1-0'));
    await clock.advance(1);
    expect(fail).toHaveBeenCalledTimes(2);
    expect(seen).toEqual([1]);
    main.readers.at(-1)!.reads.at(-1)!.answer.resolve(null);
    await broker.disconnect();
  });

  it('gives up a read that is never answered five seconds after its block time', async () => {
    const { clock, main, broker } = await connected({ blockSizeMs: 1000 });
    await broker.subscribe('t', () => {});
    await clock.advance(100);

    await clock.advance(5999);
    expect(main.readers).toHaveLength(1);
    expect(await broker.reachability()).toBe(true);
    await clock.advance(1);
    expect(main.readers[0]!.closed).toEqual(['disconnect']);
    expect(await broker.reachability()).toBe(false);
    await clock.advance(200);

    expect(main.readers).toHaveLength(2);
    // The first read after a failure waits briefly, so a recovery shows soon.
    const { args, answer } = main.readers[1]!.reads[0]!;
    expect(args[args.indexOf('BLOCK') + 1]).toBe('100');
    answer.resolve(null);
    await broker.disconnect();
  });

  it('does not read on a connection that opened after its bound', async () => {
    const { clock, main, broker } = await connected();
    const opening = Promise.withResolvers<void>();
    main.prepare = (reader) => void reader.connect.mockReturnValue(opening.promise);
    await broker.subscribe('t', () => {});
    await clock.advance(100 + 5100);
    expect(main.readers[0]!.closed).toEqual(['disconnect']);

    opening.resolve();
    await clock.advance(1);

    expect(main.readers[0]!.reads).toHaveLength(0);
    const closing = broker.disconnect();
    await clock.advance(5000);
    await closing;
  });

  it('keeps the connection when the server refuses the read, and logs the refusal once', async () => {
    const { clock, main, broker, logger } = await connected();
    await broker.subscribe('t', () => {});
    for (let n = 0; n < 3; n++) {
      await clock.advance(100);
      main.readers[0]!.reads[n]!.answer.reject(new Error('NOPERM no permissions'));
      await clock.advance(1);
    }

    expect(main.readers).toHaveLength(1);
    expect(await broker.reachability()).toBe(true);
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('NOPERM'));
    expect(logger.warn).not.toHaveBeenCalled();
    await broker.disconnect();
  });

  it.each([
    ['is already connecting', 'Redis is already connecting/connected', true],
    ['cannot connect', 'connect ECONNREFUSED', false],
  ])('a duplicate that %s', async (_name, message, reads) => {
    const { clock, main, broker } = await connected();
    main.prepare = (reader) => void reader.connect.mockRejectedValue(new Error(message));
    await broker.subscribe('t', () => {});
    await clock.advance(100);

    expect(main.readers[0]!.reads).toHaveLength(reads ? 1 : 0);
    expect(await broker.reachability()).toBe(reads);
    main.readers[0]!.reads[0]?.answer.resolve(null);
    await broker.disconnect();
  });
});

describe('closing a reader', () => {
  it('quits after the read in flight has ended', async () => {
    const { clock, main, broker } = await connected();
    const subscription = await broker.subscribe('t', () => {});
    await clock.advance(100);
    const [reader] = main.readers;

    const closing = subscription.unsubscribe();
    await clock.advance(1);
    expect(reader!.closed).toEqual([]);
    reader!.reads[0]!.answer.resolve(null);
    await closing;

    expect(reader!.closed).toEqual(['quit']);
    await broker.disconnect();
    expect(clock.timerCount()).toBe(0);
  });

  it.each(['t', undefined])('ends a read that outlives the drain by force (%s)', async (group) => {
    const { clock, main, broker } = await connected({ blockSizeMs: 60_000 });
    const subscription = await broker.subscribe(
      't',
      () => {},
      group === undefined ? { fanOut: true } : { queue: group },
    );
    await clock.advance(100);

    const closing = subscription.unsubscribe();
    await clock.advance(5000);
    await closing;

    expect(main.readers[0]!.closed).toEqual(['disconnect']);
    await broker.disconnect();
    expect(clock.timerCount()).toBe(0);
  });

  it('does not open a reader that never read only to quit it', async () => {
    const { clock, main, broker } = await connected();
    await broker.subscribe('t', () => {});

    await broker.disconnect();

    expect(main.readers[0]!.connect).not.toHaveBeenCalled();
    expect(main.readers[0]!.closed).toEqual(['disconnect']);
    expect(clock.timerCount()).toBe(0);
  });

  it('forces a reader whose QUIT is not answered', async () => {
    const { clock, main, broker } = await connected();
    main.prepare = (reader) => void reader.quit.mockReturnValue(new Promise(() => {}));
    await broker.subscribe('t', () => {});
    await clock.advance(100);
    main.readers[0]!.reads[0]!.answer.resolve(null);
    await clock.advance(1);

    const closing = broker.disconnect();
    await clock.advance(1);
    await clock.advance(1000);
    await closing;

    expect(main.readers[0]!.closed).toEqual(['disconnect']);
  });

  it('stops trying to reconnect', async () => {
    const { clock, main, broker } = await connected();
    await broker.subscribe('t', () => {});
    await clock.advance(100);
    main.readers[0]!.reads[0]!.answer.reject(reset());
    await clock.advance(1);

    await broker.disconnect();
    await clock.advance(5000);

    expect(main.readers).toHaveLength(1);
    expect(clock.timerCount()).toBe(0);
  });

  it.each(['subscribe', 'subscribeBatch'] as const)(
    'opens no reader for a %s that disconnect overtook',
    async (method) => {
      const { main, broker } = await connected();
      const group = Promise.withResolvers<string>();
      vi.spyOn(main, 'xgroup').mockReturnValueOnce(group.promise);

      const subscribing = broker[method]('t', () => {});
      await broker.disconnect();
      group.resolve('OK');

      await expect(subscribing).rejects.toThrow('disconnected while subscribing');
      expect(main.readers).toHaveLength(0);
    },
  );
});
