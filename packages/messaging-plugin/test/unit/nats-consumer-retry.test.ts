/** What the NATS broker does with a message whose handler fails or takes long. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BackendOutcomeUnknownError, BackendUnavailableError } from '@setu-ts/common';
import {
  IntegrationEventRejectedError,
  JsonSerializer,
  MessagingPlugin,
  NatsBroker,
  PublishTimeoutError,
} from '../../src/index.ts';
import type { NatsOptions } from '../../src/interfaces/index.ts';
import { clockRuntime } from '../fixtures/clock-runtime.ts';
import { FakeHeaders, FakeJetStream } from '../fixtures/fake-jetstream.ts';
import { natsErrors } from '../fixtures/nats-errors.ts';
import { findErrorInChain } from '../../src/brokers/find-error-in-chain.ts';
import { isTooLarge } from '../../src/brokers/failure-policy.ts';

const queue = { queue: 'workers' };
const STREAM = ['orders.>', '_setu_dead.MESSAGING.>'];

let server: FakeJetStream;
let clock: ReturnType<typeof clockRuntime>;
let broker: NatsBroker | undefined;
const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
const lines = (level: 'error' | 'warn' | 'info'): string[] =>
  log[level].mock.calls.map(([line]) => String(line));

async function start(
  options: NatsOptions = {},
  config: FakeJetStream['config'] = { subjects: STREAM },
): Promise<void> {
  server = new FakeJetStream(clock.runtime, config);
  broker = new NatsBroker(clock.runtime, new JsonSerializer(), {
    client: server.client,
    headersFactory: () => new FakeHeaders(),
    logger: log,
    ...options,
  });
  await broker!.connect();
}
const settle = (): Promise<void> => clock.advance(1);
/** The final answers a consumer gave, without the "still working" ones. */
const answers = (name = 'workers'): unknown[] =>
  server.consumer(name).settlements.filter(([kind]) => kind !== 'working');

beforeEach(() => {
  vi.resetAllMocks();
  clock = clockRuntime();
  broker = undefined;
});
afterEach(async () => {
  if (broker === undefined) return;
  await clock.finish(broker.disconnect());
  server.dispose();
});

describe('a failing message', () => {
  it('is delivered again after each delay, then stored as a dead letter and ended', async () => {
    await start({ consumerRetry: { maxAttempts: 3, delaysMs: [100, 1000] } });
    const seen: unknown[] = [];
    await broker!.subscribe<{ n: number }>(
      'orders.*',
      ({ n }, { topic }) => {
        seen.push([n, topic]);
        if (n === 1) throw new TypeError('boom');
      },
      queue,
    );
    server.store('orders.eu', '{"n":1}', {
      trace: 'abc',
      'Nats-Msg-Id': 'original',
      'X-Setu-Attempts': '99',
    });
    server.store('orders.us', '{"n":2}');
    await clock.advance(5000);

    expect(seen).toEqual([
      [1, 'orders.eu'],
      [2, 'orders.us'],
      [1, 'orders.eu'],
      [1, 'orders.eu'],
    ]);
    expect(answers()).toEqual([
      ['nak', 0, 100],
      ['ack', 0],
      ['nak', 100, 1000],
      ['term', 1100],
    ]);
    expect(server.dead()).toEqual([
      {
        seq: 3,
        subject: '_setu_dead.MESSAGING.orders.eu.workers',
        text: '{"n":1}',
        headers: {
          trace: 'abc',
          'x-setu-attempts': '3',
          'x-setu-topic': 'orders.eu',
          'x-setu-error': expect.stringContaining('boom'),
          'Nats-Msg-Id': 'setu-dead:1:workers',
        },
      },
    ]);
    expect(lines('warn')).toEqual([
      expect.stringMatching(
        /message 1 of orders\.eu failed \(attempt 1 of 3, next in 100 ms\).*boom/,
      ),
      expect.stringMatching(/attempt 2 of 3, next in 1000 ms/),
    ]);
    expect(lines('error')).toEqual([expect.stringMatching(/dead-lettered, attempts 3.*boom/)]);
    expect([...lines('warn'), ...lines('error')].join()).not.toContain('"n"');
  });

  it('is dead-lettered at once when no attempt can help', async () => {
    const refused = new Error('refused');
    await start({ consumerRetry: { isRetryable: (error) => Promise.resolve(error !== refused) } });
    const thrown = [
      refused,
      new IntegrationEventRejectedError({
        topic: 'orders.eu',
        expectedType: 'order',
        expectedVersion: 1,
        reason: 'malformed',
        detail: 'no envelope',
      }),
    ];
    await broker!.subscribe(
      'orders.eu',
      () => {
        throw thrown.shift();
      },
      queue,
    );
    for (const text of ['1', '2', '{not json']) server.store('orders.eu', text);
    await settle();
    expect(server.dead().map(({ text }) => text)).toEqual(
      expect.arrayContaining(['1', '2', '{not json']),
    );
    expect(server.dead().map(({ headers }) => headers['x-setu-attempts'])).toEqual(['1', '1', '1']);
  });

  it('counts a throwing isRetryable as retryable and logs it', async () => {
    await start({
      consumerRetry: {
        maxAttempts: 2,
        delaysMs: [100],
        isRetryable: () => {
          throw new Error('broken classifier');
        },
      },
    });
    const handler = vi.fn(() => Promise.reject(new Error('boom')));
    await broker!.subscribe('orders.eu', handler, queue);
    server.store('orders.eu', '1');
    await clock.advance(1000);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(lines('error').join('\n')).toContain('broken classifier');
  });

  it('with consumerRetry: false is retried for ever at the last delay and never copied', async () => {
    await start({ consumerRetry: false }, { subjects: ['orders.>'] });
    await broker!.subscribe('orders.eu', () => Promise.reject(new Error('boom')), queue);
    server.store('orders.eu', '1');
    await clock.advance(400_000);
    expect(answers().map((answer) => (answer as unknown[])[2])).toEqual([
      1000, 5000, 30_000, 120_000, 120_000, 120_000, 120_000,
    ]);
    expect(server.dead()).toEqual([]);
    expect(lines('warn')[0]).toContain('(attempt 1, next in 1000 ms)');
    expect(lines('warn').join()).not.toContain('does not keep dead letters');
  });

  it('of a fanOut subscription is logged and skipped', async () => {
    await start();
    await broker!.subscribe('orders.eu', () => Promise.reject(new Error('boom')), { fanOut: true });
    server.store('orders.eu', '1');
    server.store('orders.eu', '{not json');
    await clock.advance(10_000);
    const [name] = server.consumers.keys();
    expect(answers(name)).toEqual([
      ['term', 0],
      ['term', 0],
    ]);
    expect(lines('error')).toHaveLength(2);
    expect(lines('error')).toEqual(
      expect.arrayContaining([expect.stringMatching(/message 1 .*skipped.*boom/)]),
    );
    expect(server.dead()).toEqual([]);
  });
});

it('reads a repeated error only once', () => {
  const error = new Error('repeated');
  error.cause = error;
  const match = vi.fn(() => false);
  expect(findErrorInChain(error, match)).toBe(false);
  expect(match).toHaveBeenCalledOnce();
});

it('does not treat unrelated invalid arguments as size refusals', () => {
  expect(isTooLarge(natsErrors.invalidArgument())).toBe(false);
});

describe('a message near the size limit', () => {
  const text = JSON.stringify('x'.repeat(200));
  const fail = (): Promise<void> => Promise.reject(new Error('boom'));

  it.each(['maxPayload', 'maxMessageSize', 'maxHeaderSize'] as const)(
    'of the %s is dead-lettered without the headers about its failure',
    async (limit) => {
      await start({ consumerRetry: { maxAttempts: 2, delaysMs: [100] } });
      await broker!.subscribe('orders.eu', fail, queue);
      server.store('orders.eu', text);
      server.store('orders.eu', text, { 'x-setu-ordering-key': 'a', 'X-Setu-Attempts': '99' });
      const body = limit === 'maxHeaderSize' ? 0 : text.length;
      server[limit] = body;
      await clock.advance(50);
      server[limit] = body + 'NATS/1.0\r\nx-setu-ordering-key: a\r\n\r\n'.length;
      await clock.advance(1000);
      expect(server.dead().map((copy) => [copy.text, copy.headers])).toEqual([
        [text, {}],
        [text, { 'x-setu-ordering-key': 'a' }],
      ]);
      expect(answers().filter((answer) => (answer as string[])[0] === 'term')).toHaveLength(2);
      expect(lines('error')).toEqual(
        [1, 2].map(() => expect.stringMatching(/dead-lettered, attempts 2.*lacks headers.*boom/)),
      );
    },
  );

  it('is dead-lettered without any header when the sender wrote its own in fewer bytes', async () => {
    await start({ consumerRetry: { maxAttempts: 1, delaysMs: [100] } });
    await broker!.subscribe('orders.eu', fail, queue);
    server.store('orders.eu', text, { trace: 'abc' });
    server.maxPayload = text.length + 'NATS/1.0\r\ntrace:abc\r\n\r\n'.length;
    await clock.advance(1000);
    expect(server.dead().map((copy) => [copy.text, copy.headers])).toEqual([[text, {}]]);
  });

  it('comes back at the last delay while not even that fits', async () => {
    await start({ consumerRetry: { maxAttempts: 1, delaysMs: [100, 2000] } });
    await broker!.subscribe('orders.eu', fail, queue);
    server.maxMessageSize = 10;
    server.store('orders.eu', text);
    await clock.advance(2500);
    expect(answers()).toEqual([
      ['nak', expect.any(Number), 2000],
      ['nak', expect.any(Number), 2000],
    ]);
    expect(server.dead()).toEqual([]);
    expect(lines('error')[0]).toMatch(/could not be dead-lettered.*exceeds maximum/);
  });
});

describe('a message no copy of which could be written as it is', () => {
  const fail = (): Promise<void> => Promise.reject(new Error('boom'));

  it('is dead-lettered without headers the client cannot read', async () => {
    await start({ consumerRetry: { maxAttempts: 5, delaysMs: [100] } });
    await broker!.subscribe('orders.eu', fail, queue);
    server.unreadableHeaders = true;
    server.store('orders.eu', '1', { trace: 'abc' });
    await clock.advance(50);
    expect(server.dead().map(({ headers }) => headers)).toEqual([
      {
        'Nats-Msg-Id': 'setu-dead:1:workers',
        'x-setu-attempts': '1',
        'x-setu-topic': 'orders.eu',
        'x-setu-error': expect.stringContaining('UnreadableMessageError'),
      },
    ]);
  });

  it('is dead-lettered under a shorter subject when its own is very long', async () => {
    await start({ consumerRetry: { maxAttempts: 1, delaysMs: [100] } });
    await broker!.subscribe('orders.>', fail, queue);
    const subject = `orders.eu.${'x'.repeat(4000)}`;
    server.store(subject, '1');
    await clock.advance(50);
    expect(server.dead()).toMatchObject([
      {
        subject: expect.stringMatching(/\.orders\.eu\._long\.workers$/),
        headers: { 'x-setu-topic': subject },
      },
    ]);
  });
});

it('refuses a topic with white space', async () => {
  await start();
  for (const topic of ['orders.a b', 'orders.a\r\nb', 'orders.\t']) {
    await expect(broker!.publish(topic, 1)).rejects.toThrow(/must not contain white space/);
    await expect(broker!.subscribe(topic, () => {})).rejects.toThrow(/must not contain white/);
  }
});

describe('a stream that does not keep dead letters', () => {
  it.each([
    ['captures no dead-letter subject', { subjects: ['orders.>'] }, 'orders.eu'],
    ['drops messages without interest', { subjects: STREAM, retention: 'interest' }, 'orders.eu'],
    [
      'drops what it has acknowledged',
      { subjects: ['orders.>'], retention: 'workqueue' },
      'orders.eu',
    ],
  ])('%s: warns once and never drops the message', async (_name, config, topic) => {
    await start({ consumerRetry: { maxAttempts: 1, delaysMs: [100, 2000] } }, config);
    await broker!.subscribe(topic, () => Promise.reject(new Error('boom')), queue);
    await broker!.subscribe('orders.other', () => {}, { queue: 'other' });
    expect(lines('warn')).toEqual([expect.stringContaining('"_setu_dead.MESSAGING.>"')]);
    server.store('orders.eu', '1');
    await clock.advance(5000);
    expect(answers()).toEqual([
      ['nak', 0, 2000],
      ['nak', 2000, 2000],
      ['nak', 4000, 2000],
    ]);
    expect(server.dead()).toEqual([]);
    expect(lines('error')[0]).toMatch(/could not be dead-lettered.*again in 2000 ms.*boom/);
  });

  it('keeps the message when storing the copy fails, until it succeeds', async () => {
    await start({ consumerRetry: { maxAttempts: 1, delaysMs: [100] } });
    await broker!.subscribe('orders.eu', () => Promise.reject(new Error('boom')), queue);
    server.refused.push('_setu_dead.MESSAGING.orders.eu.workers');
    server.store('orders.eu', '1');
    await clock.advance(50);
    expect(answers()).toEqual([['nak', expect.any(Number), 100]]);
    server.refused.length = 0;
    await clock.advance(200);
    expect(answers().at(-1)).toEqual(['term', expect.any(Number)]);
    expect(server.dead()).toHaveLength(1);
  });

  it('is not suspected when its config cannot be read', async () => {
    await start({}, {} as never);
    await broker!.subscribe('orders.eu', () => {}, queue);
    expect(lines('warn')).toEqual([]);
  });

  it('is created with the dead-letter subjects when the broker creates it', async () => {
    server = new FakeJetStream(clock.runtime);
    broker = new NatsBroker(clock.runtime, new JsonSerializer(), {
      client: server.client,
      streamSubjects: ['orders.>'],
    });
    await broker!.connect();
    expect(server.config?.subjects).toEqual([
      'orders.>',
      '_setu_sched.MESSAGING.>',
      '_setu_dead.MESSAGING.>',
    ]);
  });
});

describe('a topic that begins with a wildcard on a work-queue stream', () => {
  it.each(['*', '>', '*.eu.>'])('refuses %s before any consumer is created', async (topic) => {
    await start({}, { subjects: ['>'], retention: 'workqueue' });
    await expect(broker!.subscribe(topic, () => {}, queue)).rejects.toThrow(
      /begins with a wildcard/,
    );
    await expect(
      broker!.subscribeBatch(topic, () => {}, { ...queue, maxWaitMs: 1000 }),
    ).rejects.toThrow(TypeError);
    expect([...server.consumers.keys()]).toEqual([]);
  });

  it.each(['a.*', 'a.>'])('accepts %s there', async (topic) => {
    await start({}, { subjects: ['>'], retention: 'workqueue' });
    await expect(broker!.subscribe(topic, () => {}, queue)).resolves.toBeDefined();
    await expect(
      broker!.subscribeBatch(topic.replace(/^a\./, 'b.'), () => {}, {
        queue: 'batches',
        maxWaitMs: 1000,
      }),
    ).resolves.toBeDefined();
    expect([...server.consumers.keys()].toSorted()).toEqual(['batches', 'workers']);
  });

  it('refuses overlapping filters on a work-queue stream', async () => {
    await start({}, { subjects: ['>'], retention: 'workqueue' });
    await broker!.subscribe('a.*.c', () => {}, queue);
    await expect(broker!.subscribe('a.b.*', () => {}, { queue: 'overlap' })).rejects.toMatchObject({
      code: 10100,
    });
  });

  it('accepts *.eu on a limits stream', async () => {
    await start();
    await expect(broker!.subscribe('*.eu', () => {}, queue)).resolves.toBeDefined();
    expect([...server.consumers.keys()]).toEqual(['workers']);
  });
});

describe('the framework subjects', () => {
  it.each(['_setu_dead.MESSAGING.orders.eu.workers', '_setu_sched.MESSAGING.orders.eu.1'])(
    'refuses %s as a topic',
    async (topic) => {
      await start();
      await expect(broker!.publish(topic, 1)).rejects.toThrow(TypeError);
      await expect(broker!.subscribe(topic, () => {})).rejects.toThrow(TypeError);
      await expect(broker!.subscribeBatch(topic, () => {})).rejects.toThrow(TypeError);
    },
  );

  it('never reach a subscription as wide as ">"', async () => {
    await start();
    const single = vi.fn();
    const batch = vi.fn();
    await broker!.subscribe('>', single, queue);
    await broker!.subscribeBatch('>', batch, { queue: 'batches', maxWaitMs: 1000 });
    server.store('_setu_dead.MESSAGING.orders.eu.other', '1');
    server.store('_setu_sched.MESSAGING.orders.eu.2', '2');
    await clock.advance(3000);
    expect(single).not.toHaveBeenCalled();
    expect(batch).not.toHaveBeenCalled();
    expect(answers().map((answer) => (answer as unknown[])[0])).toEqual(['ack', 'ack']);
  });
});

describe('a slow handler', () => {
  it('tells the server it is still working, and handles the message once', async () => {
    await start();
    let finish!: () => void;
    const handler = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    await broker!.subscribe('orders.eu', handler, queue);
    server.store('orders.eu', '1');
    await clock.advance(95_000);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(server.consumer('workers').settlements).toHaveLength(9);
    finish();
    await settle();
    expect(answers()).toHaveLength(1);
    // Nothing left to report: the timer is gone.
    const count = server.consumer('workers').settlements.length;
    await clock.advance(60_000);
    expect(server.consumer('workers').settlements).toHaveLength(count);
  });

  it('follows the acknowledgement wait of a consumer that already exists', async () => {
    await start();
    server.addConsumer({
      name: 'workers',
      durable_name: 'workers',
      filter_subject: 'orders.eu',
      ack_wait: 3e9,
    });
    const handler = vi.fn(() => new Promise<void>(() => {}));
    await broker!.subscribe('orders.eu', handler, queue);
    server.store('orders.eu', '1');
    await clock.advance(9500);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(server.consumer('workers').settlements.map(([, at]) => at)).toEqual([
      1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000, 9000,
    ]);
  });
});

describe('concurrency', () => {
  it('runs at most that many handlers, and the waiting messages are not delivered twice', async () => {
    await start({ concurrency: 2 });
    const finish: (() => void)[] = [];
    let most = 0;
    let running = 0;
    const seen: unknown[] = [];
    await broker!.subscribe(
      'orders.eu',
      async (message) => {
        seen.push(message);
        most = Math.max(most, ++running);
        await new Promise<void>((resolve) => finish.push(resolve));
        running--;
      },
      queue,
    );
    for (const text of ['1', '2', '3', '4', '5']) server.store('orders.eu', text);
    await clock.advance(100_000);
    expect(seen).toEqual([1, 2]);
    while (finish.length > 0) {
      finish.shift()!();
      await settle();
    }
    expect(seen).toEqual([1, 2, 3, 4, 5]);
    expect(most).toBe(2);
  });

  it('is 32 when left out', async () => {
    await start();
    const handler = vi.fn(() => new Promise<void>(() => {}));
    await broker!.subscribe('orders.eu', handler, queue);
    for (let n = 0; n < 40; n++) server.store('orders.eu', String(n));
    await settle();
    expect(handler).toHaveBeenCalledTimes(32);
  });

  it.each([0, -1, 1.5, 10_001, Number.NaN, '4' as never])('refuses %s', (concurrency) => {
    expect(() => MessagingPlugin({ broker: 'nats', concurrency })).toThrow(RangeError);
    expect(() => new NatsBroker(clock.runtime, new JsonSerializer(), { concurrency })).toThrow(
      RangeError,
    );
  });
});

it('refuses an invalid retry policy at both construction points', () => {
  const consumerRetry = { delaysMs: 5 as never };
  expect(() => MessagingPlugin({ broker: 'nats', consumerRetry })).toThrow(RangeError);
  expect(() => new NatsBroker(clock.runtime, new JsonSerializer(), { consumerRetry })).toThrow(
    RangeError,
  );
});

describe('a batch', () => {
  it('gives back a failed batch, each message by its own attempts', async () => {
    await start({ consumerRetry: { maxAttempts: 2, delaysMs: [100] } });
    const calls: unknown[][] = [];
    await broker!.subscribeBatch(
      'orders.eu',
      (batch) => {
        calls.push(batch.map(({ message }) => message));
        if (batch.some(({ message }) => message === 1)) throw new Error('boom');
      },
      { ...queue, maxSize: 10, maxWaitMs: 1000 },
    );
    server.store('orders.eu', '1');
    server.store('orders.eu', '2');
    await clock.advance(1050);
    expect(calls).toEqual([[1, 2]]);
    server.store('orders.eu', '3');
    await clock.advance(5000);
    expect(calls[1]).toHaveLength(3);
    expect(
      server
        .dead()
        .map(({ text }) => text)
        .toSorted(),
    ).toEqual(['1', '2']);
    expect(calls.at(-1)).toEqual([3]);
    expect(lines('warn')[0]).toMatch(/batch of 2 messages of orders\.eu failed \(attempt 1 of 2/);
  });

  it('dead-letters an unreadable message alone and handles the others', async () => {
    await start();
    const calls: unknown[][] = [];
    await broker!.subscribeBatch(
      'orders.eu',
      (batch) => void calls.push(batch.map(({ message }) => message)),
      { ...queue, maxWaitMs: 1000 },
    );
    for (const text of ['1', '{not json', '3']) server.store('orders.eu', text);
    await clock.advance(1100);
    expect(calls).toEqual([[1, 3]]);
    expect(server.dead().map(({ text }) => text)).toEqual(['{not json']);
  });

  it('gives a page it was still collecting back when it stops', async () => {
    await start();
    const handler = vi.fn();
    const subscription = await broker!.subscribeBatch('orders.eu', handler, {
      ...queue,
      maxWaitMs: 5000,
    });
    server.store('orders.eu', '1');
    await clock.advance(100);
    await subscription.unsubscribe();
    await settle();
    expect(handler).not.toHaveBeenCalled();
    expect(answers()).toEqual([['nak', expect.any(Number), 0]]);
  });
});

describe('stopping', () => {
  it('waits for the running handler, gives the waiting messages back, and takes no more', async () => {
    await start({ concurrency: 1 });
    let finish!: () => void;
    const seen: unknown[] = [];
    await broker!.subscribe(
      'orders.eu',
      async (message) => {
        seen.push(message);
        await new Promise<void>((resolve) => (finish = resolve));
      },
      queue,
    );
    server.store('orders.eu', '1');
    server.store('orders.eu', '2');
    await settle();
    let left: number | undefined;
    const drained = broker!.drainHandlers('shared', 5000).then((count) => (left = count));
    await clock.advance(1000);
    expect(left).toBeUndefined();
    expect(answers()).toEqual([['nak', expect.any(Number), 0]]);
    server.store('orders.eu', '3');
    finish();
    await drained;
    await clock.advance(1000);
    expect(left).toBe(0);
    expect(seen).toEqual([1]);
    expect(answers().at(-1)).toEqual(['ack', expect.any(Number)]);
  });

  it('disconnect waits for a handler before it closes the connection, at most five seconds', async () => {
    await start();
    await broker!.subscribe('orders.eu', () => new Promise(() => {}), queue);
    server.store('orders.eu', '1');
    await settle();
    const stopped = broker!.disconnect();
    await clock.advance(4000);
    expect(server.closed).toBe(false);
    await clock.finish(stopped, 2_100);
    expect(server.closed).toBe(true);
    expect(lines('warn')).toEqual([expect.stringContaining('still running')]);
  });

  it('does not wait a second time for a handler the drain gave up on', async () => {
    await start();
    await broker!.subscribe('orders.eu', () => new Promise(() => {}), queue);
    server.store('orders.eu', '1');
    await settle();
    const drained = broker!.drainHandlers('shared', 100);
    await clock.advance(100);
    expect(await drained).toBe(1);
    await clock.finish(broker!.disconnect(), 1_500);
    expect(server.closed).toBe(true);
  });

  it('keeps private subscriptions until the second step', async () => {
    await start();
    const handler = vi.fn();
    await broker!.subscribe('orders.eu', handler, { fanOut: true });
    await broker!.drainHandlers('shared', 100);
    server.store('orders.eu', '1');
    await settle();
    expect(handler).toHaveBeenCalledTimes(1);
    await broker!.drainHandlers('rest', 100);
    server.store('orders.eu', '2');
    await settle();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('reports a settlement the connection refuses, and keeps going', async () => {
    await start();
    const handler = vi.fn();
    await broker!.subscribe('orders.eu', handler, queue);
    const consumer = server.consumer('workers');
    consumer.refuses = true;
    server.store('orders.eu', '1');
    await settle();
    consumer.refuses = false;
    server.store('orders.eu', '2');
    await settle();
    expect(handler).toHaveBeenCalledTimes(2);
    expect(lines('error')).toEqual([expect.stringContaining('could not settle')]);
  });
});

describe('the connection', () => {
  it('is reported lost once and restored once, and shows in the health check', async () => {
    await start();
    expect(await broker!.reachability()).toBe(true);
    server.report('reconnecting');
    server.report('disconnect');
    server.report('disconnect');
    await settle();
    expect(await broker!.reachability()).toBe(false);
    server.report('reconnect');
    await settle();
    expect(await broker!.reachability()).toBe(true);
    expect(lines('warn')).toEqual([expect.stringContaining('connection lost')]);
    expect(lines('info')).toEqual([expect.stringContaining('connection restored')]);
  });

  it('is no longer read after disconnect', async () => {
    await start();
    expect(server.statusReaders).toBe(1);
    await broker!.disconnect();
    expect(server.statusReaders).toBe(0);
  });
});

describe('a publish JetStream does not store', () => {
  it.each([
    ['JetStream wrapper', natsErrors.notEnabled],
    ['JetStream unavailable without a cause', natsErrors.notEnabledBare],
    ['separate nats-core copies', natsErrors.noResponders],
  ])('looks up the subject after no responders (%s)', async (_label, makeError) => {
    await start();
    server.publishError = makeError('elsewhere');
    const find = vi.spyOn((await server.client.fakeJetstreamManager()).streams, 'find');
    const error = await broker!.publish('elsewhere', 1).catch((thrown: unknown) => thrown);
    expect(error).not.toBeInstanceOf(BackendUnavailableError);
    expect(String(error)).toMatch(/no stream captures this subject/);
    expect(find).toHaveBeenCalledWith('elsewhere');
    find.mockRestore();
  });

  it.each([
    ['stream name', () => Object.assign(new Error('missing'), { name: 'StreamNotFoundError' })],
    ['stream code', natsErrors.streamNotFoundByCode],
  ])('recognises a missing stream by %s after a lookup', async (_label, makeError) => {
    await start();
    server.publishError = natsErrors.noResponders();
    server.lookupError = makeError();
    await expect(broker!.publish('elsewhere', 1)).rejects.toThrow(
      'no stream captures this subject',
    );
  });

  it.each([
    ['captured subject', natsErrors.notEnabled, null, BackendUnavailableError],
    ['lookup timeout', natsErrors.noResponders, natsErrors.timeout(), BackendUnavailableError],
    ['closed connection', natsErrors.closed, null, BackendUnavailableError],
    ['draining connection', natsErrors.draining, null, BackendUnavailableError],
    [
      'connection closed during request',
      () => natsErrors.interrupted('connection closed'),
      null,
      BackendOutcomeUnknownError,
    ],
    [
      'cancelled request',
      () => natsErrors.interrupted('cancelled'),
      null,
      BackendOutcomeUnknownError,
    ],
    [
      'lost connection during request',
      () => natsErrors.interrupted('connection disconnected'),
      null,
      BackendOutcomeUnknownError,
    ],
    ['publish timeout', natsErrors.timeout, null, PublishTimeoutError],
  ] as const)('classifies %s', async (_label, makeError, lookup, kind) => {
    await start();
    server.publishError = makeError();
    server.lookupError = lookup;
    await expect(broker!.publish('orders.eu', 1)).rejects.toBeInstanceOf(kind);
  });

  it.each([
    ['directly', natsErrors.unavailable],
    ['inside a JetStream wrapper', natsErrors.wrappedUnavailable],
  ])('uses the server status %s without looking up the subject', async (_label, makeError) => {
    await start();
    server.publishError = makeError();
    const find = vi.spyOn((await server.client.fakeJetstreamManager()).streams, 'find');
    await expect(broker!.publish('elsewhere', 1)).rejects.toBeInstanceOf(BackendUnavailableError);
    expect(find).not.toHaveBeenCalled();
    find.mockRestore();
  });

  function wrap(error: Error, wrappers: number): Error {
    for (let index = 0; index < wrappers; index++) error = new Error('wrapper', { cause: error });
    return error;
  }

  it('finds no responders at the fifth entry', async () => {
    await start();
    server.publishError = wrap(natsErrors.noResponders(), 3);
    await expect(broker!.publish('elsewhere', 1)).rejects.toThrow(
      'no stream captures this subject',
    );
  });

  it.each([
    ['refused subject', natsErrors.invalidSubject],
    ['permission refusal', natsErrors.permission],
    ['oversize payload', natsErrors.maxPayload],
    ['oversize stream message', natsErrors.maxMessageSize],
    ['sixth entry', () => wrap(natsErrors.noResponders(), 4)],
    [
      'status 503 of an error that is no server answer',
      () => Object.assign(new Error('other'), { status: 503 }),
    ],
    [
      'repeated cause',
      () => {
        const error = new Error('repeated cause');
        error.cause = error;
        return error;
      },
    ],
    [
      'throwing cause getter',
      () =>
        Object.defineProperty(natsErrors.interrupted('unreadable cause'), 'cause', {
          get() {
            throw new Error('unreadable');
          },
        }) as Error,
    ],
  ] as const)('keeps the ordinary refusal for %s', async (_label, makeError) => {
    await start();
    server.publishError = makeError();
    const error = await broker!.publish('orders.eu', 1).catch((thrown: unknown) => thrown);
    expect(error).not.toBeInstanceOf(BackendUnavailableError);
    expect(error).not.toBeInstanceOf(BackendOutcomeUnknownError);
    expect(String(error)).toMatch(/did not acknowledge/);
    expect(error).toHaveProperty('cause', server.publishError);
  });
});

it('starts a new explicit queue at new messages and leaves an existing one alone', async () => {
  await start();
  server.store('orders.eu', '1');
  server.addConsumer({
    name: 'existing',
    durable_name: 'existing',
    filter_subject: 'orders.eu',
    metadata: { 'setu.queue': 'existing' },
  });
  const [fresh, existing] = [vi.fn(), vi.fn()];
  await broker!.subscribe('orders.eu', fresh, { queue: 'fresh' });
  await broker!.subscribe('orders.eu', existing, { queue: 'existing' });
  await settle();
  expect(fresh).not.toHaveBeenCalled();
  expect(existing).toHaveBeenCalledTimes(1);
});

it('a new group on a work-queue stream starts with what nobody has handled', async () => {
  await start({}, { subjects: STREAM, retention: 'workqueue' });
  server.store('orders.eu', '1');
  const seen: unknown[] = [];
  await broker!.subscribe('orders.*', (message) => void seen.push(message), queue);
  await settle();
  expect(seen).toEqual([1]);
});

describe('messages held for a handler', () => {
  it('of a page that breaks off are given back, and nothing keeps them', async () => {
    await start();
    const seen: unknown[] = [];
    await broker!.subscribeBatch(
      'orders.eu',
      (batch) => void seen.push(batch.map(({ message }) => message)),
      { ...queue, maxSize: 5, maxWaitMs: 60_000 },
    );
    const consumer = server.consumer('workers');
    const fetch = consumer.fetch.bind(consumer);
    let broken = false;
    consumer.fetch = async (options) => {
      const page = (await fetch(options)) as AsyncIterable<unknown> & object;
      if (broken) return page;
      broken = true;
      return {
        ...page,
        async *[Symbol.asyncIterator]() {
          for await (const delivery of page) {
            yield delivery;
            throw new Error('the pull broke off');
          }
        },
      };
    };
    // The first page was asked for before the fault was set.
    await clock.advance(61_000);
    server.store('orders.eu', '1');
    await settle();
    expect(answers()).toEqual([['nak', expect.any(Number), 0]]);
    await clock.advance(70_000);
    expect(seen).toEqual([[1]]);
    expect(answers().map((answer) => (answer as unknown[])[0])).toEqual(['nak', 'ack']);
  });

  it('are no longer kept once the broker has closed, also after unsubscribe', async () => {
    await start();
    const subscription = await broker!.subscribe('orders.eu', () => new Promise(() => {}), queue);
    server.store('orders.eu', '1');
    await settle();
    await clock.finish(subscription.unsubscribe());
    await clock.advance(30_000);
    const kept = server.consumer('workers').settlements.length;
    expect(kept).toBeGreaterThan(0);
    await clock.finish(broker!.disconnect());
    const { settlements } = server.consumer('workers');
    const atClose = settlements.filter(([kind]) => kind === 'working').length;
    await clock.advance(60_000);
    expect(settlements.filter(([kind]) => kind === 'working')).toHaveLength(atClose);
  });
});
